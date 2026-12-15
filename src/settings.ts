// Chat plugin settings store — port of the host's api/persona settings
// plumbing (App.tsx loadApiSettings/loadPersona, SettingsPage persistence,
// events.ts settings-changed delivery):
//
// - API + persona settings live in ctx.storage keys "api" and "persona".
//   One-time migration (initChatSettings, called from activate): when the
//   storage key is still empty, the host's localStorage values
//   ("companion:settings" / "companion:persona") are copied over. The
//   localStorage keys are NOT deleted — they stay as legacy during the
//   transition, and saves keep mirroring into them so the transition-period
//   host App keeps working.
// - The Live voice API is configured SEPARATELY from the chat backend:
//   ctx.storage "liveApi" holds its URL/model/voice and the keychain secret
//   "live-api" (account "chat:live-api") holds its key. One-time migration
//   seeds it from the old shared "api" settings (URL + key only when the old
//   provider was Gemini, since Live is Gemini-only; model/voice always).
// - The chat API key lives in the OS keychain via ctx.secrets name "api"
//   (account "chat:api"). One-time migration reads the host's legacy GLOBAL
//   "api-key" account (secret_get with no name) through the vendored tauri
//   invoke escape hatch. Saves additionally mirror the key into that legacy
//   global account so the transition-period host App (which loads its key
//   from there) keeps working; failures are logged, never thrown.
// - Cross-window sync: saves emit the plugin-namespaced events
//   "api-settings-changed" / "live-api-settings-changed" /
//   "persona-settings-changed" with full payloads
//   (the key rides in-band, like the host's settings-changed api.key, so the
//   main window never re-reads the keychain at runtime). The chat panel and
//   both settings sections subscribe via useSyncExternalStore.

import type { PluginContext } from "@companion-lab/plugin";
import type { ProviderKind } from "./net/providers";
import { tauriInvoke, tauriListen } from "./tauri";
import { DEFAULT_LIVE_SHORTCUT, normalizeShortcut } from "./shortcuts";

// ─── Shapes (host: ApiSettingsSection.tsx / events.ts PersonaSettings) ───

export type ApiSettings = {
  provider: ProviderKind;
  url: string;
  key: string;
  model: string;
  opacity: number;
  /** Model context window in tokens — drives the usage indicator and the
   *  auto-compact trigger (net/compact.ts). Lower it for local models. */
  contextWindow: number;
  /** Summarize older history into a compact note when projected context
   *  reaches COMPACT_THRESHOLD of contextWindow. */
  autoCompact: boolean;
};

/** Gemini Live voice API config, stored independently from the chat backend
 *  above (own ctx.storage entry and keychain secret). */
export type LiveApiSettings = {
  /** Gemini base URL (the Live WebSocket path is appended to its host). */
  url: string;
  key: string;
  /** Live-capable model for bidirectional voice conversation. */
  model: string;
  /** Prebuilt Live voice name (Aoede, Puck, Kore, …). */
  voice: string;
  /** Global hotkey that starts/stops a Live session; empty string disables it. */
  liveShortcut: string;
};

export type PersonaSettings = {
  companionName: string;
  userName: string;
  promptAppend: string;
};

export const DEFAULT_API_SETTINGS: ApiSettings = {
  provider: "openai",
  url: "https://api.openai.com",
  key: "",
  model: "gpt-4o-mini",
  opacity: 1.0,
  contextWindow: 128_000,
  autoCompact: true,
};

export const DEFAULT_LIVE_API_SETTINGS: LiveApiSettings = {
  url: "https://generativelanguage.googleapis.com",
  key: "",
  // Must be a native-audio Live model: some Live models (e.g. gemini-4-live)
  // accept the session but only process text input, so voice never reaches
  // them.
  model: "gemini-4-live",
  voice: "Aoede",
  liveShortcut: DEFAULT_LIVE_SHORTCUT,
};

export const DEFAULT_PERSONA_SETTINGS: PersonaSettings = {
  companionName: "",
  userName: "",
  promptAppend: "",
};

// localStorage keys — MUST match the host's so the transition works.
const LEGACY_SETTINGS_KEY = "companion:settings";
const LEGACY_PERSONA_KEY = "companion:persona";

// ctx.storage keys.
const API_STORE_KEY = "api";
const LIVE_API_STORE_KEY = "liveApi";
const PERSONA_STORE_KEY = "persona";

// ctx.secrets names (accounts become "chat:api" / "chat:live-api").
export const API_KEY_NAME = "api";
export const LIVE_API_KEY_NAME = "live-api";

// ─── Store: snapshots + subscribe/emit + cross-window sync ───

type Listener = () => void;

let ctxRef: PluginContext | null = null;
let apiSnapshot: ApiSettings = (() => {
  try {
    const raw = localStorage.getItem(LEGACY_SETTINGS_KEY);
    if (raw) {
      const legacy = JSON.parse(raw) as Record<string, unknown>;
      if (legacy && typeof legacy === "object") {
        return normalizeApi(legacy);
      }
    }
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_API_SETTINGS };
})();
let liveApiSnapshot: LiveApiSettings = (() => {
  try {
    const raw = localStorage.getItem(LEGACY_SETTINGS_KEY);
    if (raw) {
      const legacy = JSON.parse(raw) as Record<string, unknown>;
      if (legacy && typeof legacy === "object") {
        const seed = legacyLiveFields(legacy);
        return normalizeLiveApi({
          url:
            seed.provider === "gemini"
              ? seed.url
              : DEFAULT_LIVE_API_SETTINGS.url,
          model: seed.liveModel,
          voice: seed.liveVoice,
        });
      }
    }
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_LIVE_API_SETTINGS };
})();
let personaSnapshot: PersonaSettings = { ...DEFAULT_PERSONA_SETTINGS };
let loaded = false;
const listeners = new Set<Listener>();

function notify(): void {
  for (const l of [...listeners]) {
    try {
      l();
    } catch {
      /* listener errors must not break the store */
    }
  }
}

function normalizeApi(value: unknown): ApiSettings {
  const v = (value ?? {}) as Partial<ApiSettings>;
  return {
    provider: (v.provider ?? DEFAULT_API_SETTINGS.provider) as ProviderKind,
    url: typeof v.url === "string" ? v.url : DEFAULT_API_SETTINGS.url,
    model: typeof v.model === "string" ? v.model : DEFAULT_API_SETTINGS.model,
    opacity:
      typeof v.opacity === "number" && Number.isFinite(v.opacity)
        ? v.opacity
        : DEFAULT_API_SETTINGS.opacity,
    contextWindow:
      typeof v.contextWindow === "number" &&
      Number.isFinite(v.contextWindow) &&
      v.contextWindow >= 256
        ? Math.floor(v.contextWindow)
        : DEFAULT_API_SETTINGS.contextWindow,
    autoCompact:
      typeof v.autoCompact === "boolean"
        ? v.autoCompact
        : DEFAULT_API_SETTINGS.autoCompact,
    key: typeof v.key === "string" ? v.key : "",
  };
}

export function normalizeLiveApi(value: unknown): LiveApiSettings {
  const v = (value ?? {}) as Partial<LiveApiSettings>;
  return {
    // Empty is valid: liveWsUrl falls back to the Gemini host.
    url: typeof v.url === "string" ? v.url : DEFAULT_LIVE_API_SETTINGS.url,
    model:
      typeof v.model === "string" && v.model.trim()
        ? v.model
        : DEFAULT_LIVE_API_SETTINGS.model,
    voice:
      typeof v.voice === "string" && v.voice.trim()
        ? v.voice
        : DEFAULT_LIVE_API_SETTINGS.voice,
    // An explicit empty string is valid: it disables the global hotkey.
    liveShortcut:
      typeof v.liveShortcut === "string"
        ? normalizeShortcut(v.liveShortcut)
        : DEFAULT_LIVE_SHORTCUT,
    key: typeof v.key === "string" ? v.key : "",
  };
}

/** Read the pre-split shared "api" shape (live fields used to live there). */
function legacyLiveFields(value: unknown): {
  provider: ProviderKind;
  url: string;
  liveModel: string;
  liveVoice: string;
} {
  const v = (value ?? {}) as Record<string, unknown>;
  const pick = (raw: unknown, fallback: string): string =>
    typeof raw === "string" && raw.trim() ? raw : fallback;
  return {
    provider: (v.provider ?? DEFAULT_API_SETTINGS.provider) as ProviderKind,
    url: pick(v.url, DEFAULT_API_SETTINGS.url),
    liveModel: pick(v.liveModel, DEFAULT_LIVE_API_SETTINGS.model),
    liveVoice: pick(v.liveVoice, DEFAULT_LIVE_API_SETTINGS.voice),
  };
}

function normalizePersona(value: unknown): PersonaSettings {
  const v = (value ?? {}) as Partial<PersonaSettings>;
  return {
    companionName:
      typeof v.companionName === "string"
        ? v.companionName
        : DEFAULT_PERSONA_SETTINGS.companionName,
    userName:
      typeof v.userName === "string" ? v.userName : DEFAULT_PERSONA_SETTINGS.userName,
    promptAppend:
      typeof v.promptAppend === "string"
        ? v.promptAppend
        : DEFAULT_PERSONA_SETTINGS.promptAppend,
  };
}

/** The API settings without the key — the persisted shape (host: SettingsPage
 *  strips the key before writing localStorage). */
function persistedApi(api: ApiSettings): Omit<ApiSettings, "key"> {
  const { key: _key, ...rest } = api;
  return rest;
}

function persistedLiveApi(live: LiveApiSettings): Omit<LiveApiSettings, "key"> {
  const { key: _key, ...rest } = live;
  return rest;
}

/** Read the host's legacy GLOBAL "api-key" keychain account (secret_get with
 *  no name). Transitional escape hatch for the one-time migration and the
 *  legacy mirror write only. */
function legacyGlobalKey(): Promise<string | null> {
  return tauriInvoke<string | null>("secret_get").catch(() => null);
}

/** One-time key migration: namespaced "chat:api" first, else copy the legacy
 *  global account value over. Returns the live key ("" when unset). */
async function loadApiKey(): Promise<string> {
  const ctx = ctxRef;
  if (!ctx) return "";
  const direct = (await ctx.secrets.get(API_KEY_NAME).catch(() => null)) ?? "";
  if (direct) return direct;
  const legacy = (await legacyGlobalKey()) ?? "";
  if (!legacy) return "";
  await ctx.secrets.set(API_KEY_NAME, legacy).catch(() => {});
  return legacy;
}

async function persistApiKey(key: string): Promise<void> {
  const ctx = ctxRef;
  if (!ctx) return;
  try {
    await ctx.secrets.set(API_KEY_NAME, key);
  } catch (e) {
    ctx.log.warn(
      `api keychain write failed — the key still works this session but won't survive a restart: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  // Legacy mirror: keep the host's global "api-key" account in sync so the
  // transition-period App.tsx (whose fallback ChatPanel loads the key from
  // there) keeps working while both copies exist.
  void tauriInvoke("secret_set", { value: key }).catch(() => {});
}

/** The Live key is fully separate: no legacy account to migrate from or
 *  mirror into (migration seeds it once from the chat key in init). */
async function loadLiveApiKey(): Promise<string> {
  const ctx = ctxRef;
  if (!ctx) return "";
  return (await ctx.secrets.get(LIVE_API_KEY_NAME).catch(() => null)) ?? "";
}

async function persistLiveApiKey(key: string): Promise<void> {
  const ctx = ctxRef;
  if (!ctx) return;
  try {
    await ctx.secrets.set(LIVE_API_KEY_NAME, key);
  } catch (e) {
    ctx.log.warn(
      `live api keychain write failed — the key still works this session but won't survive a restart: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

/** Idempotent. Must run before the panel/sections touch the store. */
export function initChatSettings(ctx: PluginContext): void {
  if (ctxRef) return;
  ctxRef = ctx;

  // Cross-window sync: the other window's saves land here as events (full
  // payloads, key in-band).
  ctx.events.on("api-settings-changed", (payload) => {
    apiSnapshot = normalizeApi(payload);
    loaded = true;
    notify();
  });
  ctx.events.on("live-api-settings-changed", (payload) => {
    liveApiSnapshot = normalizeLiveApi(payload);
    loaded = true;
    notify();
  });
  ctx.events.on("persona-settings-changed", (payload) => {
    personaSnapshot = normalizePersona(payload);
    notify();
  });
  // Transitional ingest: while the host's own duplicate sections still exist
  // (until the host slimming step), the host settings page keeps broadcasting
  // its global "settings-changed" ({api, persona, tts, speech, …}) on every
  // save. Ingest the api/persona fields so edits through the CORE sections
  // reach this store too; after the slimming nobody emits it and this
  // listener just goes quiet.
  void tauriListen<Record<string, unknown>>("settings-changed", (payload) => {
    if (!payload || typeof payload !== "object") return;
    if ("api" in payload) {
      const next = normalizeApi(payload.api);
      if (
        JSON.stringify(persistedApi(next)) !==
          JSON.stringify(persistedApi(apiSnapshot)) ||
        next.key !== apiSnapshot.key
      ) {
        apiSnapshot = next;
        loaded = true;
        notify();
      }
    }
    if ("persona" in payload) {
      const next = normalizePersona(payload.persona);
      if (JSON.stringify(next) !== JSON.stringify(personaSnapshot)) {
        personaSnapshot = next;
        notify();
      }
    }
  }).catch(() => {});

  void (async () => {
    try {
      // One-time storage migrations from the host's localStorage keys.
      let storedApi = await ctx.storage.get<unknown>(API_STORE_KEY);
      if (storedApi == null) {
        try {
          const raw = localStorage.getItem(LEGACY_SETTINGS_KEY);
          if (raw) {
            const legacy = JSON.parse(raw) as Record<string, unknown>;
            if (legacy && typeof legacy === "object") {
              // Copy the api object; the key never migrates through
              // localStorage (it lives in the keychain).
              storedApi = persistedApi(normalizeApi(legacy));
              await ctx.storage.set(API_STORE_KEY, storedApi);
            }
          }
        } catch {
          /* ignore */
        }
      }
      let storedPersona = await ctx.storage.get<unknown>(PERSONA_STORE_KEY);
      if (storedPersona == null) {
        try {
          const raw = localStorage.getItem(LEGACY_PERSONA_KEY);
          if (raw) {
            const legacy = JSON.parse(raw);
            if (legacy && typeof legacy === "object") {
              storedPersona = legacy;
              await ctx.storage.set(PERSONA_STORE_KEY, storedPersona);
            }
          }
        } catch {
          /* ignore */
        }
      }

      const key = await loadApiKey();
      // An in-band event may have delivered settings while we loaded; only
      // fill the key in when the snapshot has none yet.
      if (!apiSnapshot.key) apiSnapshot = { ...normalizeApi(storedApi), key };

      // One-time Live split: Live used to share the chat URL/key. Seed its
      // own store from the old shape only when the old provider was Gemini
      // (Live is Gemini-only), so other providers keep the Gemini defaults.
      let storedLive = await ctx.storage.get<unknown>(LIVE_API_STORE_KEY);
      if (storedLive == null) {
        const legacy = legacyLiveFields(storedApi);
        const fromChat = legacy.provider === "gemini";
        const live = normalizeLiveApi({
          url: fromChat ? legacy.url : DEFAULT_LIVE_API_SETTINGS.url,
          key: fromChat ? key : "",
          model: legacy.liveModel,
          voice: legacy.liveVoice,
        });
        storedLive = persistedLiveApi(live);
        await ctx.storage.set(LIVE_API_STORE_KEY, storedLive);
        if (live.key) await persistLiveApiKey(live.key);
      }
      const liveKey = await loadLiveApiKey();
      // Same in-band guard as the chat settings above.
      if (!liveApiSnapshot.key) {
        liveApiSnapshot = { ...normalizeLiveApi(storedLive), key: liveKey };
      }

      loaded = true;
      personaSnapshot = normalizePersona(storedPersona);
      notify();
    } catch (e) {
      ctx.log.warn(
        `chat settings load failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      loaded = true;
      notify();
    }
  })();
}

export function subscribeChatSettings(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Stable snapshot references (useSyncExternalStore-friendly). */
export function getApiSettings(): ApiSettings {
  return apiSnapshot;
}

export function getLiveApiSettings(): LiveApiSettings {
  return liveApiSnapshot;
}

export function getPersonaSettings(): PersonaSettings {
  return personaSnapshot;
}

/** Persist the API settings: plugin storage + legacy localStorage mirror +
 *  keychain (namespaced, with legacy global mirror) + cross-window event. */
export function saveApiSettings(next: ApiSettings): void {
  const keyChanged = next.key !== apiSnapshot.key;
  apiSnapshot = normalizeApi(next);
  loaded = true;
  const ctx = ctxRef;
  void ctx?.storage.set(API_STORE_KEY, persistedApi(apiSnapshot)).catch(() => {});
  // Legacy localStorage mirror (key stripped, exactly like the host's
  // SettingsPage) so the transition-period App.tsx keeps working.
  try {
    localStorage.setItem(LEGACY_SETTINGS_KEY, JSON.stringify(persistedApi(apiSnapshot)));
  } catch {
    /* ignore */
  }
  if (keyChanged) void persistApiKey(apiSnapshot.key);
  // Full payload, key in-band (host settings-changed parity).
  ctx?.events.emit("api-settings-changed", apiSnapshot);
  notify();
}

/** Persist the Live API settings: plugin storage (key stripped) + keychain
 *  (namespaced "live-api" secret) + cross-window event. Deliberately no
 *  legacy localStorage mirror: the old single-URL shape cannot represent the
 *  split. */
export function saveLiveApiSettings(next: LiveApiSettings): void {
  const keyChanged = next.key !== liveApiSnapshot.key;
  liveApiSnapshot = normalizeLiveApi(next);
  loaded = true;
  const ctx = ctxRef;
  void ctx?.storage
    .set(LIVE_API_STORE_KEY, persistedLiveApi(liveApiSnapshot))
    .catch(() => {});
  if (keyChanged) void persistLiveApiKey(liveApiSnapshot.key);
  ctx?.events.emit("live-api-settings-changed", liveApiSnapshot);
  notify();
}

/** Persist the persona settings: plugin storage + legacy localStorage mirror
 *  + cross-window event. */
export function savePersonaSettings(next: PersonaSettings): void {
  personaSnapshot = normalizePersona(next);
  const ctx = ctxRef;
  void ctx?.storage.set(PERSONA_STORE_KEY, personaSnapshot).catch(() => {});
  try {
    localStorage.setItem(LEGACY_PERSONA_KEY, JSON.stringify(personaSnapshot));
  } catch {
    /* ignore */
  }
  ctx?.events.emit("persona-settings-changed", personaSnapshot);
  notify();
}
