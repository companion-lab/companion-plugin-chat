import { useEffect, useSyncExternalStore, type CSSProperties } from "react";
import {
  DEFAULT_LIVE_SHORTCUT,
  MIC_SHORTCUT_DEFAULT,
  readMicShortcut,
} from "./shortcuts";
import { getLiveApiSettings, subscribeChatSettings } from "./settings";
import {
  closeShortcutsMenu,
  getShortcutsMenuOpen,
  subscribeShortcutsMenu,
} from "./shortcuts-menu";

type Props = {
  liveShortcut?: string;
  micShortcut?: string;
  onClose: () => void;
};

const overlay: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 10000,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
  background: "rgba(0, 0, 0, 0.45)",
};

const card: CSSProperties = {
  width: "min(360px, 100%)",
  borderRadius: 14,
  padding: "16px 16px 14px",
  background: "var(--bg-elevated, #202124)",
  color: "var(--text-primary, #e8eaed)",
  border: "1px solid var(--border-color, rgba(255,255,255,0.12))",
  boxShadow: "0 18px 48px rgba(0,0,0,0.35)",
};

const title: CSSProperties = {
  fontSize: 13,
  fontWeight: 700,
  marginBottom: 10,
};

const row: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  padding: "10px 0",
  borderBottom: "1px solid var(--border-color, rgba(255,255,255,0.08))",
};

const label: CSSProperties = { fontSize: 13, fontWeight: 600 };
const hint: CSSProperties = { fontSize: 11, color: "var(--text-muted, #9aa0a6)", marginTop: 2 };
const kbd: CSSProperties = {
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSize: 11,
  whiteSpace: "nowrap",
  padding: "3px 7px",
  borderRadius: 6,
  background: "rgba(255,255,255,0.08)",
  border: "1px solid rgba(255,255,255,0.16)",
};
const footer: CSSProperties = { display: "flex", justifyContent: "flex-end", marginTop: 14 };
const button: CSSProperties = {
  border: 0,
  borderRadius: 8,
  padding: "6px 14px",
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  color: "#fff",
  background: "var(--accent, #6c8cff)",
};

export function ShortcutsMenu({ liveShortcut, micShortcut, onClose }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const liveKeys =
    liveShortcut === undefined
      ? DEFAULT_LIVE_SHORTCUT
      : liveShortcut.trim()
        ? liveShortcut
        : "Disabled";

  const rows = [
    {
      label: "Live conversation",
      hint: "Start or stop the live voice session",
      keys: liveKeys,
    },
    {
      label: "Microphone",
      hint: "Toggle voice listening",
      keys: micShortcut?.trim() || MIC_SHORTCUT_DEFAULT,
    },
  ];

  return (
    <div style={overlay} onClick={onClose} role="presentation">
      <div
        style={card}
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        onClick={(e) => e.stopPropagation()}
      >
        <div style={title}>Keyboard shortcuts</div>
        {rows.map((r) => (
          <div key={r.label} style={row}>
            <div>
              <div style={label}>{r.label}</div>
              <div style={hint}>{r.hint}</div>
            </div>
            <kbd style={kbd}>{r.keys}</kbd>
          </div>
        ))}
        <div style={footer}>
          <button type="button" style={button} onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/** Main-window overlay host for the context-menu shortcut list. */
export function ShortcutsMenuOverlay() {
  const open = useSyncExternalStore(subscribeShortcutsMenu, getShortcutsMenuOpen);
  const liveApi = useSyncExternalStore(subscribeChatSettings, getLiveApiSettings);
  if (!open) return null;
  return (
    <ShortcutsMenu
      liveShortcut={liveApi.liveShortcut}
      micShortcut={readMicShortcut()}
      onClose={closeShortcutsMenu}
    />
  );
}
