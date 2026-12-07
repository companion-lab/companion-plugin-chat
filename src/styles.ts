// Styles for the chat plugin, inlined from the host's app/src/ui/chat-modal.css:
// plugin bundles cannot rely on the host loading a separate stylesheet, and
// the main window loads no other CSS, so the whole file (confirm modal +
// chat panel classes, theme tokens repeated) is injected once on first render
// of any plugin component. Identical class definitions also exist in the
// settings window's settings.css, so injecting there too is a no-op visually.

let injected = false;

export function injectStyles(): void {
  if (injected || typeof document === "undefined") return;
  injected = true;
  const style = document.createElement("style");
  style.id = "chat-plugin-styles";
  style.textContent = CHAT_CSS;
  document.head.appendChild(style);
}

const CHAT_CSS = `/* Confirm modal + buttons for the main window. It loads no other stylesheet,
   so theme tokens are repeated here instead of imported from settings.css.
   Covers ConfirmModal (used by the chat clear button) with the same look as
   the settings window. */

/* Modal */
.modal-overlay {
  position: fixed;
  inset: 0;
  /* background: rgba(10, 12, 18, 0.72); */
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
  padding: 16px;
  font-family:
    -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}

.modal-card {
  width: 100%;
  max-width: 360px;
  background: #181c2d;
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-radius: 12px;
  padding: 20px;
}

.modal-title {
  font-size: 15px;
  font-weight: 700;
  color: #f0f3f6;
  margin-bottom: 8px;
}

/* Modal header with close button (rendered by ConfirmModal) */
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: -20px -20px 14px;
  padding: 12px 12px 12px 20px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 12px 12px 0 0;
}

.modal-head .modal-title {
  margin-bottom: 0;
}

.modal-x {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: #565f89;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, transform 0.09s ease;
}

.modal-x:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.07);
  color: #f0f3f6;
}

.modal-x:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.modal-msg {
  font-size: 13px;
  color: #9aa5ce;
  line-height: 1.45;
  margin-bottom: 20px;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

/* Button variants (subset used by ConfirmModal) */
.btn-secondary,
.btn-danger,
.btn-ghost {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  border-radius: 8px;
  padding: 7px 14px;
  cursor: pointer;
  border: 1px solid transparent;
  transition: all 0.15s ease;
  font-family: inherit;
  white-space: nowrap;
}

.btn-secondary {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(255, 255, 255, 0.09);
  color: #f0f3f6;
}

.btn-secondary:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.09);
  border-color: rgba(255, 255, 255, 0.16);
}

.btn-danger {
  background: rgba(247, 118, 142, 0.12);
  color: #f7768e;
  border-color: rgba(247, 118, 142, 0.25);
}

.btn-danger:hover:not(:disabled) {
  background: #f7768e;
  color: #0f111a;
}

.btn-ghost {
  background: transparent;
  color: #9aa5ce;
}

.btn-ghost:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.04);
  color: #f0f3f6;
}

.modal-actions button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.modal-actions .btn-danger.is-busy:disabled {
  opacity: 1;
  cursor: wait;
}

/* ============================== */
/* Chat panel (avatar window)     */
/* ============================== */

.cp-root {
  position: fixed;
  bottom: 10px;
  left: 10px;
  right: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  pointer-events: auto;
  /* No backdrop-filter here: WKWebView composites the blurred backdrop as a
     sharp-edged rectangle behind the rounded panel on the transparent window.
     Opacity carries the contrast instead. */
  background: rgba(11, 14, 23, 0.88);
  border-radius: 14px;
  padding: 10px 12px 12px;
  color: #edf0fb;
  font-size: 12px;
  /* Micro-interaction: the panel lifts a touch on hover. Box-shadow only —
     a real border would shift the 1px layout. */
  box-shadow: 0 0 0 0 rgba(143, 157, 255, 0);
  transition: box-shadow 0.2s ease;
}

.cp-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cp-head-title {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.9px;
  text-transform: uppercase;
  color: rgba(154, 166, 209, 0.8);
}

.cp-head-count {
  font-size: 10px;
  color: #5d6789;
  font-variant-numeric: tabular-nums;
}

.cp-head-spacer {
  flex: 1;
}

/* Session switcher: header button (opens the picker) + popover (SessionList.tsx).
   The button restyles the old .cp-head-title span look — buttons need their
   own font reset. */
.cp-sess-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 150px;
  min-width: 0;
  padding: 2px 5px;
  margin-left: -5px;
  border: none;
  border-radius: 6px;
  background: transparent;
  font-family: inherit;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.9px;
  text-transform: uppercase;
  color: rgba(154, 166, 209, 0.8);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}

.cp-sess-btn:hover {
  background: rgba(255, 255, 255, 0.06);
  color: #c6cdf0;
}

.cp-sess-btn-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cp-sess-chevron {
  flex: none;
  opacity: 0.7;
}

.cp-sess-pop {
  position: absolute;
  top: 36px;
  left: 12px;
  right: 12px;
  z-index: 30;
  display: flex;
  flex-direction: column;
  background: rgba(15, 18, 30, 0.97);
  border: 1px solid rgba(143, 157, 255, 0.18);
  border-radius: 12px;
  padding: 6px;
  box-shadow: 0 12px 32px rgba(5, 8, 16, 0.5);
}

.cp-sess-new {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 7px 9px;
  border: none;
  border-radius: 8px;
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  color: #c6cdf0;
  cursor: pointer;
  transition: background 0.15s ease;
}

.cp-sess-new:hover {
  background: rgba(143, 157, 255, 0.14);
}

.cp-sess-divider {
  height: 1px;
  margin: 4px 6px;
  background: rgba(255, 255, 255, 0.08);
}

.cp-sess-list {
  overflow-y: auto;
  max-height: 190px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.cp-sess-row {
  display: flex;
  align-items: center;
  border-radius: 8px;
}

.cp-sess-row:hover {
  background: rgba(255, 255, 255, 0.05);
}

.cp-sess-row-active {
  background: rgba(143, 157, 255, 0.12);
}

.cp-sess-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 4px 7px 9px;
  border: none;
  border-radius: 8px 0 0 8px;
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  text-align: left;
  color: #edf0fb;
  cursor: pointer;
}

/* Active-session dot: invisible on the other rows. */
.cp-sess-dot {
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: transparent;
}

.cp-sess-row-active .cp-sess-dot {
  background: #8f9dff;
}

.cp-sess-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cp-sess-time {
  flex: none;
  font-size: 10px;
  color: #5d6789;
  font-variant-numeric: tabular-nums;
}

.cp-sess-del {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-right: 4px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #5d6789;
  opacity: 0.55;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, opacity 0.15s ease;
}

.cp-sess-del:hover {
  background: rgba(255, 125, 151, 0.14);
  color: #ff7d97;
  opacity: 1;
}

/* Context usage chip (auto-compact indicator) */
.cp-ctx {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 10px;
  color: #5d6789;
  font-variant-numeric: tabular-nums;
}

.cp-ctx-bar {
  width: 44px;
  height: 3px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.09);
  overflow: hidden;
}

.cp-ctx-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: #9aa6d1;
  transition: width 0.3s ease, background 0.3s ease;
}

.cp-ctx-warn {
  color: #ffb454;
}

.cp-ctx-warn .cp-ctx-fill {
  background: #ffb454;
}

.cp-ctx-hot {
  color: #ff7d97;
}

.cp-ctx-hot .cp-ctx-fill {
  background: #ff7d97;
}

/* Compacted-history divider (summary note in the transcript) */
.cp-compact-note {
  align-self: center;
  max-width: 90%;
  text-align: center;
  font-size: 10px;
  line-height: 1.45;
  color: #8a94b8;
  background: rgba(255, 255, 255, 0.05);
  border: 1px dashed rgba(154, 166, 209, 0.25);
  border-radius: 999px;
  padding: 3px 10px;
  cursor: help;
}

.cp-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  border: none;
  background: transparent;
  color: #5d6789;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, transform 0.09s ease;
}

.cp-clear:hover:not(:disabled) {
  background: rgba(255, 125, 151, 0.14);
  color: #ff7d97;
}

.cp-clear:disabled {
  opacity: 0.35;
  cursor: default;
}

/* Messages */
.cp-msgs {
  overflow-y: auto;
  max-height: 150px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 2px;
}

.cp-msgs::-webkit-scrollbar {
  width: 8px;
}

.cp-msgs::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.12);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: content-box;
}

.cp-msg {
  display: flex;
}

.cp-msg-user {
  justify-content: flex-end;
}

.cp-msg-assistant {
  justify-content: flex-start;
}

.cp-bubble {
  position: relative;
  max-width: 86%;
  padding: 7px 11px;
  border-radius: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-wrap: break-word;
  overflow-wrap: break-word;
}

.cp-bubble-user {
  background: linear-gradient(135deg, rgba(143, 157, 255, 0.3), rgba(143, 157, 255, 0.18));
  border: 1px solid rgba(143, 157, 255, 0.32);
  border-bottom-right-radius: 5px;
  color: #e8ecff;
}

.cp-bubble-assistant {
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-bottom-left-radius: 5px;
  color: #dde3f7;
}

.cp-bubble-streaming::after {
  content: "▍";
  margin-left: 1px;
  color: #8f9dff;
  animation: cp-caret 1s steps(2) infinite;
}

@keyframes cp-caret {
  50% {
    opacity: 0;
  }
}

.cp-copy {
  position: absolute;
  top: 4px;
  right: 4px;
  font-size: 10px;
  line-height: 1;
  padding: 3px 5px;
  border-radius: 5px;
  opacity: 0;
  transition: opacity 0.15s ease, background 0.15s ease, transform 0.09s ease;
  cursor: pointer;
  background: rgba(11, 14, 23, 0.6);
  border: none;
  color: inherit;
}

.cp-bubble:hover .cp-copy {
  opacity: 0.85;
}

.cp-copy:hover {
  opacity: 1 !important;
  background: rgba(143, 157, 255, 0.25);
}

/* Status rows */
.cp-live {
  display: flex;
  align-items: center;
  gap: 7px;
  font-style: italic;
  font-size: 11.5px;
  color: rgba(154, 166, 209, 0.95);
  padding: 1px 4px;
}

.cp-live-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: 50%;
  background: #74e0a2;
  box-shadow: 0 0 8px rgba(116, 224, 162, 0.6);
  animation: cp-pulse 1.6s ease-in-out infinite;
}

@keyframes cp-pulse {
  50% {
    opacity: 0.45;
  }
}

.cp-wake {
  font-style: italic;
  font-size: 11.5px;
  color: #8f9dff;
  padding: 1px 4px;
}

/* Waiting for the first token of a turn */
.cp-waiting {
  display: flex;
  align-items: center;
  gap: 7px;
  font-style: italic;
  font-size: 11.5px;
  color: rgba(154, 166, 209, 0.85);
  padding: 1px 4px;
}

.cp-waiting .cp-live-dot {
  background: #8f9dff;
  box-shadow: 0 0 8px rgba(143, 157, 255, 0.6);
}

/* Live reasoning from thinking models */
.cp-think {
  max-width: 86%;
  border: 1px dashed rgba(143, 157, 255, 0.28);
  border-radius: 12px;
  border-bottom-left-radius: 5px;
  background: rgba(143, 157, 255, 0.06);
  padding: 6px 10px 7px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.cp-think-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.7px;
  text-transform: uppercase;
  color: rgba(143, 157, 255, 0.9);
}

.cp-think-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: 50%;
  background: #8f9dff;
  box-shadow: 0 0 8px rgba(143, 157, 255, 0.6);
  animation: cp-pulse 1.6s ease-in-out infinite;
}

.cp-think-text {
  font-size: 11px;
  font-style: italic;
  line-height: 1.45;
  color: rgba(201, 210, 255, 0.75);
  white-space: pre-wrap;
  word-wrap: break-word;
  overflow-wrap: break-word;
}

.cp-turn-notice {
  background: rgba(138, 180, 248, 0.1);
  border: 1px solid rgba(138, 180, 248, 0.25);
  color: var(--c-text, #fff);
  border-radius: 9px;
  padding: 6px 10px;
  font-size: 11.5px;
  line-height: 1.4;
  overflow-wrap: anywhere;
  min-width: 0;
}

.cp-err {
  background: rgba(255, 125, 151, 0.1);
  border: 1px solid rgba(255, 125, 151, 0.25);
  color: #ff7d97;
  border-radius: 9px;
  padding: 6px 10px;
  font-size: 11.5px;
  line-height: 1.4;
}

/* Clarifying question — laid out inside a normal assistant chat bubble
   (the bubble itself supplies background/border/padding). */
.cp-ask {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cp-ask-q {
  font-weight: 600;
  color: #e8ecff;
}

.cp-ask-opts {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
}

.cp-ask-opt {
  padding: 5px 12px;
  font-size: 11.5px;
  font-weight: 550;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(143, 157, 255, 0.35);
  color: #c9d2ff;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, transform 0.09s ease;
  font-family: inherit;
}

.cp-ask-opt:hover {
  background: rgba(143, 157, 255, 0.22);
  color: #edf0fb;
}

.cp-ask-hint {
  font-size: 10px;
  color: #5d6789;
}

.cp-ask-skip {
  background: transparent;
  border: none;
  padding: 0;
  font-size: 10px;
  color: #9aa4cb;
  text-decoration: underline;
  cursor: pointer;
  transition: color 0.15s ease, transform 0.09s ease;
  font-family: inherit;
}

.cp-ask-skip:hover {
  color: #edf0fb;
}

/* Input row */
.cp-inputrow {
  display: flex;
  gap: 7px;
  align-items: center;
}

.cp-input {
  flex: 1;
  min-width: 0;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.11);
  border-radius: 11px;
  padding: 8px 12px;
  font-size: 12px;
  font-family: inherit;
  color: #edf0fb;
  outline: none;
  color-scheme: dark;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.cp-input::placeholder {
  color: #5d6789;
}

.cp-input:focus {
  border-color: #8f9dff;
  box-shadow: 0 0 0 3px rgba(143, 157, 255, 0.15);
}

.cp-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  flex-shrink: 0;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.11);
  background: rgba(255, 255, 255, 0.055);
  color: #9aa4cb;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, transform 0.09s ease;
}

.cp-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.1);
  color: #edf0fb;
}

.cp-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.cp-btn-mic-on {
  background: rgba(255, 125, 151, 0.16) !important;
  border-color: rgba(255, 125, 151, 0.45) !important;
  color: #ff7d97 !important;
  box-shadow: 0 0 0 4px rgba(255, 125, 151, 0.12);
  animation: cp-pulse 1.6s ease-in-out infinite;
}

.cp-btn-send {
  background: linear-gradient(180deg, #97a5ff, #6a79ec);
  border: 1px solid transparent;
  color: #0a0c14;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.3);
}

.cp-btn-send:hover:not(:disabled) {
  background: linear-gradient(180deg, #a7b2ff, #7585f2);
  color: #0a0c14;
}

/* While the model is generating, the send slot becomes the stop button and
   carries the loading pulse — the text input keeps keyboard focus after
   sending, and its focus halo must not read as the activity indicator. */
.cp-inputrow.cp-busy .cp-input,
.cp-inputrow.cp-busy .cp-input:focus {
  border-color: rgba(255, 255, 255, 0.11);
  box-shadow: none;
}

.cp-btn-stop-busy {
  animation: cp-glow 1.6s ease-in-out infinite;
}

@keyframes cp-glow {
  0%,
  100% {
    box-shadow: 0 0 0 3px rgba(255, 125, 151, 0.18);
  }
  50% {
    box-shadow: 0 0 0 7px rgba(255, 125, 151, 0.34);
  }
}

.cp-btn-stop {
  background: rgba(255, 125, 151, 0.14);
  border-color: rgba(255, 125, 151, 0.35);
  color: #ff7d97;
}

.cp-btn-stop:hover:not(:disabled) {
  background: rgba(255, 125, 151, 0.24);
  color: #ff7d97;
}

/* ============================== */
/* Attachments                    */
/* ============================== */

.cp-attach-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 2px 6px;
}

/* Pending chips (ChatInput) and transcript chips (MessageBubble) */
.cp-attach-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 180px;
  padding: 4px 6px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(143, 157, 255, 0.28);
  color: #c9d2ff;
  font-size: 10.5px;
  line-height: 1.2;
}

.cp-attach-chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.cp-attach-chip-img {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  object-fit: cover;
  flex-shrink: 0;
}

.cp-attach-chip-x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: #7d87ab;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, transform 0.09s ease;
}

.cp-attach-chip-x:hover {
  background: rgba(255, 125, 151, 0.18);
  color: #ff7d97;
}

/* Transcript thumbnails (MessageBubble) */
.cp-attach-thumb {
  display: inline-block;
  max-width: 200px;
  max-height: 130px;
  border-radius: 9px;
  overflow: hidden;
  border: 1px solid rgba(143, 157, 255, 0.3);
  line-height: 0;
  cursor: zoom-in;
}

.cp-attach-thumb img {
  max-width: 200px;
  max-height: 130px;
  object-fit: cover;
  display: block;
}

/* ============================== */
/* Press feedback                  */
/* ============================== */

/* A quick compress on click for every interactive control, matching the
   drag-react feel. The transition lists above already carry the transform
   property; .modal-actions button transitions all properties. */
.cp-btn:active:not(:disabled),
.cp-clear:active:not(:disabled),
.cp-attach-chip-x:active,
.cp-ask-opt:active,
.cp-ask-skip:active,
.cp-copy:active,
.modal-x:active:not(:disabled),
.modal-actions button:active:not(:disabled) {
  transform: scale(0.94);
}
`;
