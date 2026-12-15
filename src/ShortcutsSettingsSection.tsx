// Settings → Shortcuts: centralized, editable list of the app's global
// hotkeys. The Live hotkey is owned by the chat panel and persisted with the
// Live API settings; the microphone hotkey is owned by the stt plugin's
// MicShortcutController and persisted in the shared "companion:ui" blob. Both
// owners re-register from their respective change events, so saving here is
// enough — no restart required.

import {
  useEffect,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { PluginContext } from "@companion-lab/plugin";
import {
  getLiveApiSettings,
  saveLiveApiSettings,
  subscribeChatSettings,
} from "./settings";
import {
  DEFAULT_LIVE_SHORTCUT,
  MIC_SHORTCUT_DEFAULT,
  normalizeShortcut,
  readMicShortcut,
  shortcutFromEvent,
} from "./shortcuts";
import { applyUiPrefs, UI_PREFS_EVENT } from "./ui-prefs";
import { tauriListen } from "./tauri";

type RecordingTarget = "live" | "mic" | null;

const inputStyle = { flex: 1, fontSize: 12 } as const;
const resetButtonStyle = { padding: "5px 10px", fontSize: 11, flexShrink: 0 } as const;

export function ShortcutsSettingsSection({ ctx }: { ctx: PluginContext }) {
  const liveApi = useSyncExternalStore(subscribeChatSettings, getLiveApiSettings);
  const [micShortcut, setMicShortcut] = useState(readMicShortcut);
  const [recording, setRecording] = useState<RecordingTarget>(null);
  const { FormField, SectionCard, TextInput, Button } = ctx.ui as Record<string, any>;

  // The stt plugin (or another settings window) can change the mic shortcut;
  // keep this recorder's displayed value in sync.
  useEffect(() => {
    let off: (() => void) | null = null;
    tauriListen<Record<string, unknown>>(UI_PREFS_EVENT, () => {
      setMicShortcut(readMicShortcut());
    })
      .then((unlisten) => {
        off = unlisten;
      })
      .catch(() => {});
    return () => {
      off?.();
    };
  }, []);

  const onRecorderKeyDown =
    (target: Exclude<RecordingTarget, null>) =>
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      e.preventDefault();
      const combo = shortcutFromEvent(e.nativeEvent);
      if (!combo) return; // still on modifiers; keep recording
      const value = normalizeShortcut(combo);
      setRecording(null);

      if (target === "live") {
        saveLiveApiSettings({ ...liveApi, liveShortcut: value });
      } else {
        applyUiPrefs(ctx, { micShortcut: value });
        setMicShortcut(value);
      }
    };

  const liveValue = liveApi.liveShortcut || DEFAULT_LIVE_SHORTCUT;
  const micValue = micShortcut || readMicShortcut();

  return (
    <SectionCard title="Keyboard shortcuts">
      <FormField
        label="Live conversation"
        hint="Global hotkey to start or stop the live voice session, even when the app is unfocused. Click the field, then press a new combination."
      >
        <div style={{ display: "flex", gap: 6 }}>
          <TextInput
            value={recording === "live" ? "Press keys…" : liveValue}
            readOnly
            onKeyDown={onRecorderKeyDown("live")}
            onFocus={() => setRecording("live")}
            onBlur={() => setRecording(null)}
            placeholder={DEFAULT_LIVE_SHORTCUT}
            style={inputStyle}
          />
          <Button
            variant="secondary"
            onClick={() =>
              saveLiveApiSettings({
                ...liveApi,
                liveShortcut: DEFAULT_LIVE_SHORTCUT,
              })
            }
            style={resetButtonStyle}
          >
            Reset
          </Button>
        </div>
      </FormField>

      <FormField
        label="Microphone"
        hint="Global hotkey to toggle voice listening. The Speech Recognition plugin owns OS registration; this writes the same shared shortcut preference."
      >
        <div style={{ display: "flex", gap: 6 }}>
          <TextInput
            value={recording === "mic" ? "Press keys…" : micValue}
            readOnly
            onKeyDown={onRecorderKeyDown("mic")}
            onFocus={() => setRecording("mic")}
            onBlur={() => setRecording(null)}
            placeholder={MIC_SHORTCUT_DEFAULT}
            style={inputStyle}
          />
          <Button
            variant="secondary"
            onClick={() => {
              applyUiPrefs(ctx, { micShortcut: MIC_SHORTCUT_DEFAULT });
              setMicShortcut(MIC_SHORTCUT_DEFAULT);
            }}
            style={resetButtonStyle}
          >
            Reset
          </Button>
        </div>
      </FormField>
    </SectionCard>
  );
}
