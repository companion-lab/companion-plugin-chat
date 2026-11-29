// Session picker popover: opened from the chat panel header (cp-sess-btn).
// "New chat" is pinned on top; sessions sort by most recent update; the
// active one is highlighted. A row click switches; ✕ deletes — whether that
// needs a confirm is the panel's call (it knows which sessions have
// messages). Closes on Escape / outside click.
//
// The popover is an absolutely-positioned child of the fixed-position panel
// root, overlaying the transcript: the panel hugs the window bottom, so
// there is nothing to open into below it.

import { useEffect, useRef } from "react";
import type { SessionMeta } from "./chat-history";

/** Compact relative timestamp for a session's last update. */
export function formatRelativeTime(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts);
  const MIN = 60_000;
  if (diff < MIN) return "just now";
  if (diff < 60 * MIN) return `${Math.floor(diff / MIN)}m ago`;
  if (diff < 24 * 60 * MIN) return `${Math.floor(diff / (60 * MIN))}h ago`;
  const days = Math.floor(diff / (24 * 60 * MIN));
  if (days < 7) return new Date(ts).toLocaleDateString(undefined, { weekday: "short" });
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

type SessionListProps = {
  sessions: SessionMeta[];
  activeId: string | null;
  onNew: () => void;
  onSwitch: (id: string) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
};

export function SessionList({
  sessions,
  activeId,
  onNew,
  onSwitch,
  onDelete,
  onClose,
}: SessionListProps) {
  const rootRef = useRef<HTMLDivElement>(null);

  // Outside click + Escape close. Listeners go on the document; clicks
  // inside the popover (including on its buttons) never bubble past it.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (
        rootRef.current &&
        e.target instanceof Node &&
        !rootRef.current.contains(e.target)
      ) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);

  return (
    <div className="cp-sess-pop" ref={rootRef} role="menu" aria-label="Chat sessions">
      <button type="button" className="cp-sess-new" onClick={onNew}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
          <path d="M12 5v14" />
          <path d="M5 12h14" />
        </svg>
        New chat
      </button>
      {sorted.length > 0 && <div className="cp-sess-divider" />}
      <div className="cp-sess-list">
        {sorted.map((s) => (
          <div
            key={s.id}
            className={`cp-sess-row${s.id === activeId ? " cp-sess-row-active" : ""}`}
          >
            <button
              type="button"
              className="cp-sess-main"
              onClick={() => onSwitch(s.id)}
              title={s.title}
            >
              <span className="cp-sess-dot" aria-hidden="true" />
              <span className="cp-sess-title">{s.title}</span>
              <span className="cp-sess-time">{formatRelativeTime(s.updatedAt)}</span>
            </button>
            <button
              type="button"
              className="cp-sess-del"
              onClick={() => onDelete(s.id)}
              title={`Delete “${s.title}”`}
              aria-label={`Delete ${s.title}`}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
