// Port of the host's app/src/ui/organisms/ChatPanel.tsx — the avatar's AI
// conversation, now plugin-owned.
//
// Differences from the host (all host props are gone; the component reads
// everything from plugin surfaces so the main-window override needs no
// props beyond the plugin context):
// - api/provider + persona settings come from the plugin settings store
//   (./settings.ts) instead of App.tsx props.
// - Reply shaping (emotion/motion etc.) is contributed by whichever plugin
//   owns the avatar runtime via ctx.reply.register (ReplyContribution); the
//   panel just forwards parsed reply fields to its `apply`.
// - Speech goes through ctx.services: streamed reply TTS via
//   ctx.services.tts().createStream (the host App.tsx used to own the stream;
//   speaking state is now panel-local), STT via ctx.services.stt() — with the
//   voice plugin absent, recognition is disabled with an explicit error.
// - Wake word + STT engine kind are read transitionally from the voice
//   the STT plugin's localStorage "companion:stt" (the stt plugin owns that
//   store since the voice split); live updates arrive through the
//   cross-window DOM storage event.
// - Barge-in toggle is read from the ui-prefs localStorage
//   "companion:ui" (owned by the stt plugin's Voice Input section since it
//   moved out of the host Interface section) and updated via the
//   host-global "ui-prefs-changed" event.
// - Global "mic-toggle" (host shortcut), "mic-active-changed" (voice plugin
//   reaction), and the alarms/calendar "plugin:*:alarm-fired" announcements
//   use the vendored tauri bridge (plugin ctx.events is namespaced).
// - STT idle-unload reads the host perf config via the vendored bridge.
// - History lives in the plugin chat-history store (ctx.storage-backed) as
//   multiple sessions; the header title opens the session picker
//   (SessionList.tsx) — new chat / switch / delete.
// - ConfirmModal comes from the host UI kit (ctx.ui).

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
  useSyncExternalStore,
} from "react";
import type { PluginContext, TtsStream } from "@companion-lab/plugin";
import type { ChatMessage } from "./net/protocol";
import type { TurnRecord } from "./chat-history";
import type { ProviderUsage } from "./net/types";
import { RouterClient } from "./net/ws";
import {
  buildSystemPrompt,
  getReplyContribution,
  replyToolName,
  tagKinds,
} from "./net/reply";
import { StructuredStream } from "./net/structured";
import {
  setAskUserHandler,
  clearAskUserHandler,
  type AskUserRequest,
} from "./net/ask-user";
import {
  splitForCompact,
  summarizeMessages,
  applyCompact,
  COMPACT_TIMEOUT_MS,
} from "./net/compact";
import {
  tauriListen,
  tauriEmit,
  tauriInvoke,
  globalShortcutRegister,
  globalShortcutUnregister,
  type ShortcutEvent,
} from "./tauri";
import { DEFAULT_LIVE_SHORTCUT, normalizeShortcut, shortcutFromEvent } from "./shortcuts";
import { normalizeWakeWord, extractWakeCommand } from "./wakeword";
import { MessageBubble } from "./MessageBubble";
import { ChatInput } from "./ChatInput";
import { SessionList } from "./SessionList";
import { injectStyles } from "./styles";
import {
  getChatHistory,
  interruptedReply,
  failedReply,
  setHistorySnapshot,
  flushChatHistorySave,
  subscribeChatHistory,
  getSessions,
  getActiveSessionId,
  subscribeSessions,
  newChatSession,
  switchChatSession,
  deleteChatSession,
  type Msg,
} from "./chat-history";
import {
  buildWire,
  estimateTokens,
  estimateContextTokens,
  COMPACT_THRESHOLD,
} from "./context";
import { fetchMemoryContext } from "./net/memory";
import {
  LiveSession,
  liveWsUrl,
  LIVE_OUTPUT_RATE,
} from "./net/live/gemini-live";
import { LiveAudioPlayer } from "./net/live/playback";
import { EchoGate } from "./net/live/echo-gate";
import { openWebviewMicWithTimeout, type LiveMic } from "./net/live/mic";
import type { LiveFunctionResponse } from "./net/live/protocol";
import {
  ScreenFrameStream,
  visionCaptureSource,
} from "./net/live/screen-frames";
import {
  execMcpCall,
  fetchMcpTools,
  isToolDisabled,
  liveSystemHint,
  toGeminiDeclarations,
} from "./net/tools";
import type { McpWireTool } from "./net/types";
import { parseToolMedia, truncateToolOutput } from "./net/media-parts";
import {
  readAttachments,
  attachmentTokenEstimate,
  type PendingAttachment,
} from "./net/attachments";
import {
  getApiSettings,
  getLiveApiSettings,
  getPersonaSettings,
  subscribeChatSettings,
} from "./settings";

/** Backstop for Live tool execution: the server waits for a response, so a
 *  hung tool must still produce one. */
const LIVE_TOOL_TIMEOUT_MS = 120_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`tool timed out after ${ms} ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// Echo guard / barge-in tuning lives in net/live/echo-gate.ts: while the Live
// model speaks, mic chunks are treated as speaker echo and not sent back; the
// threshold adapts to the observed echo level and sustained louder speech
// counts as the user interrupting.
//
// Treat playback as ongoing for this long after the last audio frame, so
// gaps between scheduled buffers and the room's reverb tail do not leak the
// model's own voice back to the server (which would answer itself with a
// second voice). Tuned from traces where the echo measured ~0.016 RMS.
const LIVE_PLAYBACK_HOLDOFF_MS = 1200;

// A local echo-gate barge-in is provisional until the server confirms the
// interrupt. If the server sends no `interrupted` within this window, the
// trigger was the model's own speaker echo: restore turn audio/state instead
// of leaving TTS muted and the tool task overridden.
const BARGE_CONFIRM_MS = 700;

// Global-shortcut delivery and the focused-window keydown fallback can both
// arrive for one physical press; collapse the duplicate like the mic path.
const LIVE_SHORTCUT_DEDUPE_MS = 300;

// How long the question card waits for an answer before dismissing itself;
// the tool loop then receives a "no answer" result. Must stay shorter than
// the handler backstop in net/ask-user.ts.
const ASK_TIMEOUT_MS = 120_000;

import { sanitizeTurnRecord } from "./turn-journal";

type PanelTurn = {
  id: string;
  /** Last storage-acknowledged observations; retirement never promotes an in-flight receipt. */
  record: TurnRecord;
  hasClarification?: boolean;
  sessionId: string | null;
  aborter: AbortController;
  client: RouterClient;
  finalized: boolean;
  partial: string;
  checkpointTimer?: ReturnType<typeof setTimeout>;
  checkpointDirty?: boolean;
  journalBarrier?: boolean;
};
// Live display stays frame-driven. Ordinary partial saves are bounded and
// backpressured; semantic journal barriers are never delayed by this timer.
const CHECKPOINT_INTERVAL_MS = 1000;
function cancelCheckpoint(turn: PanelTurn): void {
  if (turn.checkpointTimer !== undefined) clearTimeout(turn.checkpointTimer);
  turn.checkpointTimer = undefined;
}
function pendingCheckpoint(history: Msg[], turn: PanelTurn, record = turn.record): Msg[] {
  const meaningful =
    turn.hasClarification || record.tools.length || !!turn.partial;
  return [
    ...history.filter((m) => !(m.pending && m.turnId === turn.id)),
    {
      role: "assistant",
      text: turn.partial,
      turnId: turn.id,
      completion: "interrupted",
      pending: true,
      ...(meaningful ? { turnRecord: structuredClone(record) } : {}),
    },
  ];
}
type PendingAsk = AskUserRequest & { resolve: (answer: string) => void; owner: PanelTurn };

// ─── Transitional voice/ui-prefs reads (the voice plugin owns that store) ──

type SttSettingsLike = {
  wakeWord?: string;
  sttProvider?: "local" | "cloud";
};

// Raw mic capture surface for speech-to-speech (Gemini Live). It is newer
// than the SDK types bundled with this plugin, so probe it structurally.
type RawCapture = {
  start: () => Promise<void>;
  take: () => Promise<{ samples: number[]; sample_rate: number }>;
  stop: () => Promise<void>;
};
type SttWithRawCapture = { createRawCapture?: () => RawCapture | null };
type SttLike = NonNullable<ReturnType<PluginContext["services"]["stt"]>>;

function sttRawCapture(ctx: PluginContext): RawCapture | null {
  const stt = ctx.services.stt() as (SttLike & SttWithRawCapture) | null;
  return stt?.createRawCapture?.() ?? null;
}

function readSttSettings(): SttSettingsLike {
  try {
    const raw = localStorage.getItem("companion:stt");
    if (raw) return JSON.parse(raw) as SttSettingsLike;
  } catch {
    /* ignore */
  }
  return {};
}

function readBargeIn(): boolean {
  try {
    const raw = localStorage.getItem("companion:ui");
    if (raw) {
      const prefs = JSON.parse(raw) as { bargeIn?: boolean };
      return prefs.bargeIn !== false;
    }
  } catch {
    /* ignore */
  }
  return true;
}

// Set while this panel is mounted so the stt plugin's MicShortcutOverlay
// hands the host mic shortcut off to us (must match MicShortcutOverlay.tsx).
const CHAT_PANEL_PRESENT_FLAG = "companion:chat-panel-present";

/** Display-only voice-tag cleanup: the active voice plugin may know the
 *  canonical bracket form of its emotion tags (sakura rewrites the model's
 *  blended <<happy4>> / [happy4] / (happy4) into 【happy4】). Applied at render
 *  so the raw text — which the voice engine re-parses at speak time — stays
 *  untouched; the voice still gets the emotion even when this normalizer is
 *  absent (stock tts has no tag list to normalize against). */
function displayTagged(ctx: PluginContext, text: string): string {
  if (!text) return text;
  return ctx.services.tts()?.normalizeVoiceTags?.(text) ?? text;
}

export function ChatPanel({ ctx }: { ctx: PluginContext }) {
  injectStyles();

  const api = useSyncExternalStore(subscribeChatSettings, getApiSettings);
  const liveApi = useSyncExternalStore(
    subscribeChatSettings,
    getLiveApiSettings,
  );
  const persona = useSyncExternalStore(
    subscribeChatSettings,
    getPersonaSettings,
  );
  const history = useSyncExternalStore(subscribeChatHistory, getChatHistory);
  const sessions = useSyncExternalStore(subscribeSessions, getSessions);
  const activeSessionId = useSyncExternalStore(
    subscribeSessions,
    getActiveSessionId,
  );

  // Session picker popover (header title button) + pending delete from the
  // picker/trash, resolved through ConfirmModal.
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Forward-declared so the session handlers can stop an in-flight turn.
  const stopRef = useRef<() => void>(() => {});
  const attachmentEpochRef = useRef(0);

  const [input, setInput] = useState("");
  // Files picked/pasted but not sent yet (see net/attachments.ts). Cleared
  // on send; chips render in ChatInput above the row.
  const [pending, setPending] = useState<PendingAttachment[]>([]);
  const [streaming, setStreaming] = useState("");
  // Live reasoning text from thinking models. Transient: never persisted to
  // history, never spoken.
  const [thinking, setThinking] = useState("");
  const thinkingRafRef = useRef(0);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const clientRef = useRef<RouterClient | null>(null);
  const isSendingRef = useRef(false);
  const activeTurnRef = useRef<PanelTurn | null>(null);
  const checkpointSavingRef = useRef(false);
  const ownsTurn = useCallback((turn: PanelTurn) =>
    activeTurnRef.current === turn && !turn.finalized && getActiveSessionId() === turn.sessionId, []);
  const [turnNotice, setTurnNotice] = useState<string | null>(null);
  // Messages typed while a turn is in flight, replayed when it finishes.
  // Attachments ride along so a queued send doesn't lose its files.
  const pendingQueueRef = useRef<
    Array<{ text: string; attachments?: PendingAttachment[]; sessionId: string | null }>
  >([]);
  // Auto-compact (net/compact.ts): server-reported usage of the last turn
  // (the real context fill), the transient compacting state, and its guard
  // against concurrent sends while a summary is in flight.
  const [usage, setUsage] = useState<ProviderUsage | null>(null);
  const lastUsageRef = useRef<ProviderUsage | null>(null);
  const [compacting, setCompacting] = useState(false);
  const compactingRef = useRef(false);
  // Batch token renders: the LLM fires many tokens/sec; coalesce them into
  // one React update per animation frame.
  const streamRafRef = useRef(0);
  // Live stream text buffer (runTurn writes, the ask-card handler may clear
  // a silent question out of it — see the ask handler below).
  const streamAccRef = useRef("");
  const speechGenerationRef = useRef(0);

  // Active clarifying question from the ask_user tool: shown as a card, the
  // user's reply resolves the pending tool call inside the running LLM turn.
  const [pendingAsk, setPendingAsk] = useState<PendingAsk | null>(null);
  const pendingAskRef = useRef<PendingAsk | null>(null);
  pendingAskRef.current = pendingAsk;
  const askTimerRef = useRef<number | null>(null);

  // Reply shaping: fields already applied for the current turn, so a final
  // record that repeats a mid-stream tag doesn't re-trigger (a repeated
  // triggerMotion would restart the motion). Reset per turn in runTurn.
  const appliedReplyRef = useRef<Record<string, unknown>>({});
  const applyReplyData = useCallback((data: Record<string, unknown>) => {
    if (!data || typeof data !== "object") return;
    const reply = getReplyContribution();
    if (!reply) return;
    const fresh: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (appliedReplyRef.current[k] === v) continue;
      appliedReplyRef.current[k] = v;
      fresh[k] = v;
    }
    if (Object.keys(fresh).length) reply.apply(fresh);
  }, []);

  // ─── Speech (panel-owned, via ctx.services) ───
  // The stream is created lazily on the first token, exactly like the host's
  // App.tsx did. Settings are empty: the voice provider resolves its own
  // stored TTS settings.
  const streamTtsRef = useRef<TtsStream | null>(null);
  const [speaking, setSpeaking] = useState(false);

  const onViseme = useCallback(
    (name: string, weight?: number) => ctx.avatar.setViseme(name, weight),
    [ctx],
  );

  const stopStream = useCallback(() => {
    speechGenerationRef.current++;
    streamTtsRef.current?.stop();
    streamTtsRef.current = null;
    ctx.avatar.setViseme("neutral");
    setSpeaking(false);
  }, [ctx]);

  const handleSpeakingChange = useCallback((v: boolean) => {
    setSpeaking(v);
  }, []);

  const onStreamToken = useCallback(
    (token: string) => {
      const owner = activeTurnRef.current;
      if (!token || !owner || !ownsTurn(owner)) return;
      if (!streamTtsRef.current) {
        const tts = ctx.services.tts();
        const generation = ++speechGenerationRef.current;
        const live = () => speechGenerationRef.current === generation;
        streamTtsRef.current = tts.createStream(
          {},
          (name, weight) => { if (live()) onViseme(name, weight); },
          () => {
            if (!live()) return;
            ctx.avatar.setViseme("neutral");
            streamTtsRef.current = null;
          },
          (value) => { if (live()) handleSpeakingChange(value); },
        );
      }
      streamTtsRef.current.push(token);
    },
    [ctx, onViseme, handleSpeakingChange, ownsTurn],
  );

  const onStreamStart = useCallback(() => {
    stopStream();
  }, [stopStream]);

  const onStreamDone = useCallback((_fullText: string) => {
    streamTtsRef.current?.flush();
  }, []);

  // Barge-in guards: ignore TTS-onset clicks, cooldown between triggers.
  const speechStartRef = useRef(0);
  const lastBargeRef = useRef(0);
  // Latest onToken, for speaking ask_user questions through the TTS pipeline.
  const onTokenRef = useRef(onStreamToken);
  onTokenRef.current = onStreamToken;

  useEffect(() => {
    if (speaking || streaming) speechStartRef.current = Date.now();
  }, [speaking, streaming]);

  // STT
  const [micActive, setMicActive] = useState(false);
  const [liveText, setLiveText] = useState("");
  const [armed, setArmed] = useState(false);
  const armedRef = useRef(false);
  // Both engines share this interface; ChatPanel only talks to it.
  type SttEngine = {
    start(): Promise<void>;
    stop(): Promise<unknown>;
    setBargeInListener(fn: ((energy: number) => void) | null): void;
    discardPending(): void;
    shouldSend(text: string): boolean;
  };
  const sttRef = useRef<SttEngine | null>(null);
  // Set when the user explicitly stops the mic, so the wake-word auto-start
  // effect doesn't restart dormant listening against their intent.
  const micUserOffRef = useRef(false);
  // Engine kind is transitional: read from the voice plugin's store.
  const sttProviderRef = useRef<"local" | "cloud">(
    readSttSettings().sttProvider ?? "local",
  );

  // ─── Live conversation (Gemini Live API, speech-to-speech) ───
  // One long-lived WebSocket session owns the mic while active; the normal
  // turn-based STT/TTS pipeline is stopped for its duration.
  const [liveActive, setLiveActive] = useState(false);
  const [liveState, setLiveState] = useState<
    "connecting" | "listening" | "speaking"
  >("connecting");
  const liveActiveRef = useRef(false);
  const liveRef = useRef<LiveSession | null>(null);
  const livePlayerRef = useRef<LiveAudioPlayer | null>(null);
  const liveCaptureRef = useRef<RawCapture | null>(null);
  const livePollRef = useRef<number | null>(null);
  // Incremental transcripts of the turn in flight (input and output).
  const liveInRef = useRef("");
  const liveOutRef = useRef("");
  const liveAbortRef = useRef<AbortController | null>(null);
  // Webview mic (echo-cancelled) when available, native raw capture otherwise.
  const liveWebMicRef = useRef<LiveMic | null>(null);

  // Screen sharing rides the Live session: frames come from the vision
  // plugin's capability and go out as realtimeInput.video blobs.
  const [screenOn, setScreenOn] = useState(false);
  const screenRef = useRef<ScreenFrameStream | null>(null);
  const screenFramesRef = useRef(0);

  // Persisted Live diagnostics (the webview console is not reachable in a
  // packaged app): "liveDebug" in plugin storage, read back from disk.
  const liveDebugRef = useRef<string[]>([]);
  const liveDebug = useCallback(
    (line: string) => {
      liveDebugRef.current.push(
        `${new Date().toISOString().slice(11, 23)} ${line}`,
      );
      if (liveDebugRef.current.length > 80) liveDebugRef.current.shift();
      void ctx.storage.set("liveDebug", liveDebugRef.current).catch(() => {});
    },
    [ctx],
  );

  // Wake word: transitional read from the voice plugin's localStorage store.
  const [wakeWord, setWakeWord] = useState(
    () => readSttSettings().wakeWord ?? "",
  );
  const wakeRef = useRef("");
  wakeRef.current = normalizeWakeWord(wakeWord);
  const pendingWakeTimeout = useRef<number | null>(null);

  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;
  const suppressUntilRef = useRef(0);
  const prevSpeakingRef = useRef(false);

  const suppressed = useCallback(
    () => speakingRef.current || Date.now() < suppressUntilRef.current,
    [],
  );

  // Barge-in toggle: ui-prefs (localStorage "companion:ui"), owned by the
  // stt plugin's Voice Input section.
  const [bargeInEnabled, setBargeInEnabled] = useState(readBargeIn);
  const bargeInRef = useRef(bargeInEnabled);
  bargeInRef.current = bargeInEnabled;

  useEffect(() => {
    if (speaking) {
      prevSpeakingRef.current = true;
      sttRef.current?.discardPending();
      return;
    }
    if (!prevSpeakingRef.current) return;
    prevSpeakingRef.current = false;
    suppressUntilRef.current = Date.now() + 1000;
    const t = window.setTimeout(() => {
      sttRef.current?.discardPending();
    }, 1050);
    return () => window.clearTimeout(t);
  }, [speaking]);

  const disarm = useCallback(() => {
    armedRef.current = false;
    setArmed(false);
    if (pendingWakeTimeout.current !== null) {
      window.clearTimeout(pendingWakeTimeout.current);
      pendingWakeTimeout.current = null;
    }
  }, []);

  const arm = useCallback(() => {
    armedRef.current = true;
    setArmed(true);
    if (pendingWakeTimeout.current !== null)
      window.clearTimeout(pendingWakeTimeout.current);
    pendingWakeTimeout.current = window.setTimeout(() => {
      disarm();
    }, 8000);
  }, [disarm]);

  useEffect(() => {
    stopRef.current();
    clientRef.current = new RouterClient(
      api.provider,
      api.url,
      api.key,
      api.model,
      persona,
    );
  }, [api.provider, api.url, api.key, api.model, persona]);

  useEffect(
    () => () => {
      sttRef.current?.stop();
    },
    [],
  );

  // Flush any pending debounced save on unmount.
  useEffect(
    () => () => {
      stopRef.current();
      void flushChatHistorySave().catch(() => ctx.log.warn("chat history save failed"));
    },
    [],
  );

  const historyRef = useRef(history);
  historyRef.current = history;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  // The session-id checks below read the STORE (getActiveSessionId) rather
  // than render state: store state updates synchronously on commit — the
  // render refs lag, and the very first message of a fresh state would
  // otherwise look like a mid-flight session switch.

  const commitHistory = useCallback((next: Msg[]) => {
    // The store snapshot is the single source of truth; the panel re-renders
    // through its subscription. Persistence is debounced inside the store
    // and keyed to the session active when the save was scheduled — switches
    // flush first, so a write can never land in the wrong transcript.
    setHistorySnapshot(next);
    historyRef.current = next;
  }, []);

  const scheduleCheckpoint = useCallback(
    function schedule(turn: PanelTurn) {
      if (
        !ownsTurn(turn) ||
        !turn.checkpointDirty ||
        turn.journalBarrier ||
        checkpointSavingRef.current ||
        turn.checkpointTimer !== undefined
      )
        return;
      const timer = setTimeout(() => {
        if (turn.checkpointTimer !== timer) return;
        turn.checkpointTimer = undefined;
        if (!ownsTurn(turn) || turn.journalBarrier) return;
        turn.checkpointDirty = false;
        checkpointSavingRef.current = true;
        commitHistory(pendingCheckpoint(historyRef.current, turn));
        // Flush instead of repeatedly resetting the store's trailing debounce.
        // At most one ordinary checkpoint per panel can wait for storage.
        void flushChatHistorySave()
          .catch(() => ctx.log.warn("chat history save failed"))
          .finally(() => {
            checkpointSavingRef.current = false;
            const owner = activeTurnRef.current;
            if (owner) schedule(owner);
          });
      }, CHECKPOINT_INTERVAL_MS);
      turn.checkpointTimer = timer;
    },
    [ownsTurn, commitHistory, ctx],
  );

  // Resolve the pending ask_user tool call with `answer` ("" = skipped,
  // timed out or cancelled) and keep the Q&A in the transcript so it stays
  // in context for the next turn.
  const answerAsk = useCallback(
    (answer: string) => {
      const ask = pendingAskRef.current;
      if (!ask) return false;
      pendingAskRef.current = null;
      setPendingAsk(null);
      if (askTimerRef.current !== null) {
        window.clearTimeout(askTimerRef.current);
        askTimerRef.current = null;
      }
      if (!ownsTurn(ask.owner)) { ask.resolve(""); return false; }
      const text = answer.trim();
      if (text) {
        ask.owner.hasClarification = true;
        if (ask.silent && ask.owner.partial.trim() === ask.question.trim()) ask.owner.partial = "";
        commitHistory(pendingCheckpoint([
          ...historyRef.current,
          { role: "assistant", text: ask.question, turnId: ask.owner.id },
          { role: "user", text, turnId: ask.owner.id },
        ], ask.owner));
        // Memory capture: onDone only sees the final reply, so the clarifying
        // question and the user's answer are captured here instead.
        const now = Date.now();
        ctx.events.emit("message", {
          role: "assistant",
          text: ask.question,
          ts: now,
        });
        ctx.events.emit("message", { role: "user", text, ts: now });
      }
      ask.resolve(text);
      return true;
    },
    [ctx, commitHistory, ownsTurn],
  );

  const answerAskRef = useRef(answerAsk);
  answerAskRef.current = answerAsk;

  // Turn ended without the question being answered (stop, error): release
  // the card so a stale prompt can't swallow the next message.
  const dismissAsk = useCallback(() => {
    answerAskRef.current("");
  }, []);

  const finishIncomplete = useCallback(
    (
      turn: PanelTurn,
      status: "interrupted" | "failed",
      error?: Error,
      info?: { backendMayContinue: boolean },
    ) => {
      if (activeTurnRef.current !== turn || turn.finalized) return;
      cancelCheckpoint(turn);
      turn.checkpointDirty = false;
      turn.finalized = true;
      turn.aborter.abort();
      const cancelInfo = turn.client.cancel();
      if (getActiveSessionId() === turn.sessionId) {
        const meaningful =
          turn.hasClarification || turn.record.tools.length || !!turn.partial;
        const terminal: Msg = {
          ...(status === "interrupted"
            ? interruptedReply(turn.partial)
            : failedReply(turn.partial)),
          turnId: turn.id,
          ...(meaningful ? { turnRecord: structuredClone(turn.record) } : {}),
        };
        commitHistory([
          ...historyRef.current
            .filter((m) => !(m.pending && m.turnId === turn.id))
            .map((m) =>
              m.turnId === turn.id ? { ...m, contextOnly: true } : m,
            ),
          terminal,
        ]);
      }
      if (streamRafRef.current) cancelAnimationFrame(streamRafRef.current);
      if (thinkingRafRef.current) cancelAnimationFrame(thinkingRafRef.current);
      streamRafRef.current = thinkingRafRef.current = 0;
      stopStream();
      ctx.services.tts().stop();
      dismissAsk();
      setStreaming("");
      setThinking("");
      compactingRef.current = false;
      setCompacting(false);
      setErr(error?.message ?? null);
      const backendMayContinue =
        info?.backendMayContinue ||
        cancelInfo?.backendMayContinue ||
        (error as { phase?: string } | undefined)?.phase === "tool";
      setTurnNotice(
        backendMayContinue
          ? "Cancelled in chat; backend tool work may finish at its own deadline."
          : null,
      );
      pendingQueueRef.current.splice(0);
      isSendingRef.current = false;
      setSending(false);
      activeTurnRef.current = null;
    },
    [commitHistory, stopStream, ctx, dismissAsk],
  );

  // Whether this panel started the backend screen stream (vs. reusing one the
  // Vision settings tab already had running).
  const screenStartedRef = useRef(false);

  // Stop forwarding screen frames (toggle off, Live stop, vision disabled)
  // and release the backend screen stream when we started it.
  const stopScreen = useCallback(() => {
    screenRef.current?.stop();
    screenRef.current = null;
    screenFramesRef.current = 0;
    if (screenStartedRef.current) {
      screenStartedRef.current = false;
      const provider = visionCaptureSource(ctx).consume();
      const stopped = provider?.methods.stopScreen?.();
      void stopped?.then(
        () => liveDebug("screen stopped"),
        (e) => liveDebug(`screen stop failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
    setScreenOn(false);
  }, [ctx, liveDebug]);

  const screenStartingRef = useRef(false);

  // Toggle screen sharing inside the running Live session. Requires the
  // vision plugin's capture capability; the frame rate and width follow the
  // Vision settings tab (vision.status), so there is one place to configure
  // the stream.
  const toggleScreen = useCallback(() => {
    if (screenRef.current) {
      stopScreen();
      return;
    }
    if (!liveActiveRef.current || screenStartingRef.current) return;
    screenStartingRef.current = true;
    void (async () => {
      try {
        const source = visionCaptureSource(ctx);
        const provider = source.consume();
        if (!provider) {
          setErr("Screen sharing needs the Vision plugin");
          return;
        }
        let fps = 2;
        let maxWidth = 1280;
        // Unknown status: assume we start the stream, so teardown stops it.
        screenStartedRef.current = true;
        try {
          const status = (await provider.methods.screenConfig?.()) as
            | {
                screen?: {
                  streaming?: boolean;
                  config?: { fps?: number; max_width?: number };
                };
              }
            | undefined;
          screenStartedRef.current = status?.screen?.streaming !== true;
          const cfg = status?.screen?.config;
          if (typeof cfg?.fps === "number" && cfg.fps > 0) {
            fps = Math.min(10, Math.max(1, Math.round(cfg.fps)));
          }
          if (typeof cfg?.max_width === "number" && cfg.max_width > 0) {
            maxWidth = cfg.max_width;
          }
        } catch {
          /* defaults: the backend clamps anyway */
        }
        if (!liveActiveRef.current || screenRef.current) return;
        screenFramesRef.current = 0;
        const stream = new ScreenFrameStream(source, {
          fps,
          maxWidth,
          onFrame: (data, mime) => {
            if (!liveActiveRef.current) return;
            liveRef.current?.sendVideo(data, mime);
            screenFramesRef.current++;
            if (
              screenFramesRef.current === 1 ||
              screenFramesRef.current % 20 === 0
            ) {
              liveDebug(`screen frames=${screenFramesRef.current}`);
            }
          },
          onError: (msg) => {
            setErr(msg);
            stopScreen();
          },
          onDebug: (msg) => liveDebug(`screen ${msg}`),
        });
        screenRef.current = stream;
        setScreenOn(true);
        liveDebug(`screen start fps=${fps} width=${maxWidth}`);
        void stream.start();
      } finally {
        screenStartingRef.current = false;
      }
    })();
  }, [ctx, liveDebug, stopScreen]);

  // Tear the Live session down: socket, mic capture, playback, screen
  // sharing and the per-session abort. Idempotent; safe from onClose
  // handlers.
  const stopLive = useCallback(() => {
    if (!liveActiveRef.current) return;
    liveActiveRef.current = false;
    setLiveActive(false);
    stopScreen();
    if (livePollRef.current !== null) {
      window.clearTimeout(livePollRef.current);
      livePollRef.current = null;
    }
    liveAbortRef.current?.abort();
    liveAbortRef.current = null;
    const webMic = liveWebMicRef.current;
    liveWebMicRef.current = null;
    if (webMic) {
      void webMic.stop().then(
        () => liveDebug("mic stopped (webview)"),
        (e) =>
          liveDebug(
            `mic stop failed: ${e instanceof Error ? e.message : String(e)}`,
          ),
      );
    }
    const cap = liveCaptureRef.current;
    liveCaptureRef.current = null;
    if (cap) {
      void cap.stop().then(
        () => liveDebug("mic stopped"),
        (e) =>
          liveDebug(
            `mic stop failed: ${e instanceof Error ? e.message : String(e)}`,
          ),
      );
    }
    // Belt and braces: release any turn-based capture this panel still owns.
    const stt = sttRef.current;
    sttRef.current = null;
    if (stt) void stt.stop().catch(() => {});
    setMicActive(false);
    const session = liveRef.current;
    liveRef.current = null;
    session?.close();
    livePlayerRef.current?.dispose();
    livePlayerRef.current = null;
    liveInRef.current = "";
    liveOutRef.current = "";
    setStreaming("");
    setThinking("");
    setLiveText("");
    ctx.avatar.setViseme("neutral");
  }, [ctx, stopScreen, liveDebug]);

  // Start (or, when already running, stop) a Live speech-to-speech session.
  // Requires the Gemini provider, a key, and the STT plugin's raw capture.
  const startLive = useCallback(async () => {
    // Persisted diagnostics: the webview console is not reachable in a
    // packaged app, so the Live path records its progress in plugin
    // storage ("liveDebug") for post-mortem inspection.
    liveDebugRef.current = [];
    const dbg = liveDebug;
    dbg(`invoke provider=gemini model=${liveApi.model} hasKey=${!!liveApi.key}`);
    if (liveActiveRef.current) {
      dbg("already active -> stopping");
      stopLive();
      return;
    }
    if (!liveApi.key) {
      setErr("Set a Gemini Live API key first");
      return;
    }
    // Prefer the webview mic: getUserMedia can enable the browser's echo
    // cancellation, which is what makes a true bidirectional conversation
    // possible (the mic stays open while the model talks). Must be started
    // inside the click gesture; the native capture is the fallback.
    const webMicPromise = openWebviewMicWithTimeout(4000);
    const cap = sttRawCapture(ctx);
    setErr(null);
    // Prime WebAudio inside the click gesture: WKWebView may never start a
    // context created later, when the first model audio arrives. Model audio
    // bypasses TTS: the Live voice IS the speech; RMS drives the mouth.
    const player = new LiveAudioPlayer({
      sampleRate: LIVE_OUTPUT_RATE,
      onDebug: dbg,
      onLevel: (rms) => {
        if (!liveActiveRef.current) return;
        if (rms > 0.008) {
          ctx.avatar.setViseme("aa", Math.min(1, rms * 6));
          setLiveState("speaking");
        } else {
          ctx.avatar.setViseme("neutral");
          setLiveState("listening");
        }
      },
    });
    player.prime();
    livePlayerRef.current = player;
    setTurnNotice(null);
    disarm();
    // Keep the wake-word effect from restarting normal listening while Live
    // owns the mic.
    micUserOffRef.current = true;
    try {
      await sttRef.current?.stop();
    } catch {
      /* already stopped */
    }
    sttRef.current = null;
    setMicActive(false);
    setLiveText("");
    stopStream();
    ctx.services.tts().stop();

    const webMic = await webMicPromise;
    if (!webMic && !cap) {
      player.dispose();
      livePlayerRef.current = null;
      setErr("Live conversation needs microphone access");
      return;
    }
    const micEchoCancelled = webMic?.echoCancelled ?? false;

    liveActiveRef.current = true;
    setLiveActive(true);
    setLiveState("connecting");
    liveInRef.current = "";
    liveOutRef.current = "";
    const abort = new AbortController();
    liveAbortRef.current = abort;

    // Memory recall for the session prompt: query with the last user text.
    const lastUser =
      [...historyRef.current].reverse().find((m) => m.role === "user")?.text ??
      "";
    const memoryContext = await fetchMemoryContext(lastUser).catch(() => "");
    if (!liveActiveRef.current) {
      player.dispose();
      return;
    }
    // Avatar reply shaping: a voice session has no JSON reply schema, so the
    // model sets emotion/motion through the avatar_response tool (handled in
    // onToolCall), and any inline <<tag>> prose it emits is parsed out of the
    // output transcript.
    const reply = getReplyContribution();
    const kinds = tagKinds(reply);
    let tagStream = kinds.length ? new StructuredStream(kinds) : null;
    appliedReplyRef.current = {};
    let tools: unknown[] = [];
    let wireTools: McpWireTool[] = [];
    try {
      wireTools = (await fetchMcpTools()).filter(
        (t) => !isToolDisabled(t.qualified),
      );
      tools = toGeminiDeclarations(wireTools);
    } catch {
      /* tools are optional */
    }
    // The Live socket is long-lived and server-driven, so the multi-step
    // instruction that the turn-based providers get from mcpSystemHint must
    // ride in the setup message; otherwise the model answers after one tool.
    const systemInstruction =
      buildSystemPrompt(persona, memoryContext) +
      (reply
        ? `\n\nThis is a live voice conversation. Speak your reply exactly once and never repeat or restate it. If you want to show an emotion or motion, mark it inline as <<emotion:name>> or <<motion:name>>; those tags are stripped from the display, so never mention or speak them aloud.`
        : "") +
      liveSystemHint(wireTools);
    // The avatar reply tool is deliberately NOT declared here: in Live the
    // model calls it repeatedly, and every tool response splits the spoken
    // reply into another turn (duplicated voice). Emotion/motion come from
    // inline tags in the output transcript instead (tagStream below).
    if (!liveActiveRef.current) {
      player.dispose();
      return;
    }

    const commitLive = (role: "user" | "assistant", text: string) => {
      const t = text.trim();
      if (!t) return;
      // Safety net: the model sometimes re-generates the same turn (e.g. it
      // heard its own tail); don't store or announce it twice.
      const last = historyRef.current[historyRef.current.length - 1];
      if (last && last.role === role && last.text.trim() === t) {
        liveDebug(`duplicate ${role} turn suppressed (${t.length} chars)`);
        return;
      }
      commitHistory([...historyRef.current, { role, text: t }]);
      ctx.events.emit("message", { role, text: t, ts: Date.now() });
    };
    let audioFrames = 0;
    let audioSamples = 0;
    // Mic-side counters outlive the poll loop so the close handler can tell
    // "model never answered voice" apart from a genuine server close.
    let micChunks = 0;
    let micSamples = 0;
    let micPeak = 0;
    let echoDropped = 0;
    // Echo/barge-in state: the gate classifies each mic chunk as speaker
    // echo (drop) or user speech (send / barge-in). modelAudioMuted keeps the
    // rest of an interrupted turn from resuming playback locally while the
    // server catches up with the barge-in.
    const echoGate = new EchoGate();
    let modelAudioMuted = false;
    let lastModelAudioAt = 0;
    let provisionalUnmuteTimer: ReturnType<typeof setTimeout> | null = null;
    const clearProvisionalUnmute = () => {
      if (provisionalUnmuteTimer !== null) {
        clearTimeout(provisionalUnmuteTimer);
        provisionalUnmuteTimer = null;
      }
    };
    // Loudest mic RMS observed while the model was speaking (tuning aid).
    let maxPlayingRms = 0;
    // Some input devices deliver levels beyond [-1, 1]; PCM16 would hard-clip
    // them into noise. Ride the gain down on hot chunks, recover slowly.
    let micGain = 1;

    const session = new LiveSession(
      {
        url: liveWsUrl(liveApi.url, liveApi.key),
        model: liveApi.model,
        voice: liveApi.voice,
        systemInstruction,
        tools,
      },
      {
        onReady: () => {
          dbg("setupComplete");
          if (!liveActiveRef.current) return;
          setLiveState("listening");
          void (async () => {
            if (webMic) {
              liveWebMicRef.current = webMic;
              dbg(`mic started (webview sr=${webMic.sampleRate} aec=${webMic.echoCancelled})`);
            } else {
              try {
                await cap!.start();
                dbg("mic started (native)");
              } catch (e) {
                dbg(`mic start failed: ${e instanceof Error ? e.message : String(e)}`);
                if (!liveActiveRef.current) return;
                setErr(e instanceof Error ? e.message : String(e));
                stopLive();
                return;
              }
              if (!liveActiveRef.current) {
                void cap!.stop().catch(() => {});
                return;
              }
              liveCaptureRef.current = cap!;
            }
            if (!liveActiveRef.current) {
              void webMic?.stop().catch(() => {});
              return;
            }
            // Poll mic PCM and stream it up. 50 ms cadence keeps latency low
            // without flooding the socket with tiny frames.
            const poll = async () => {
              if (!liveActiveRef.current) return;
              if (!webMic && liveCaptureRef.current !== cap) return;
              let input = new Float32Array(0);
              let rate = 0;
              try {
                if (webMic) {
                  input = await webMic.take();
                  rate = webMic.sampleRate;
                } else if (cap) {
                  const chunk = await cap.take();
                  input = Float32Array.from(chunk.samples);
                  rate = chunk.sample_rate;
                }
              } catch {
                /* transient backend hiccup: keep polling */
              }
              const n = input.length;
                let chunkPeak = 0;
                let sumSq = 0;
                for (let i = 0; i < n; i++) {
                  const s = input[i];
                  const a = Math.abs(s);
                  if (a > chunkPeak) chunkPeak = a;
                  if (a > micPeak) micPeak = a;
                  sumSq += s * s;
                }
                if (n) {
                  const target = chunkPeak > 0.99 ? 0.95 / chunkPeak : 1;
                  micGain =
                    target < micGain
                      ? target
                      : micGain + (target - micGain) * 0.02;
                  micSamples += n;
                  micChunks++;
                  if (micChunks === 1) {
                    dbg(`mic chunk#1 n=${n} sr=${rate} peak=${chunkPeak.toFixed(3)} gain=${micGain.toFixed(2)} aec=${micEchoCancelled}`);
                  } else if (micChunks % 20 === 0) {
                    dbg(`mic chunks=${micChunks} samples=${micSamples} peak=${micPeak.toFixed(3)} gain=${micGain.toFixed(2)}`);
                  }
                }
                if (n && liveActiveRef.current) {
                  const scaled = new Float32Array(n);
                  for (let i = 0; i < n; i++) scaled[i] = input[i] * micGain;

                  const player = livePlayerRef.current;
                  const playing =
                    !modelAudioMuted &&
                    ((player?.playing ?? false) ||
                      Date.now() - lastModelAudioAt < LIVE_PLAYBACK_HOLDOFF_MS);
                  if (!playing) {
                    echoGate.endBurst();
                    session.sendAudio(scaled, rate);
                  } else {
                    const rms = Math.sqrt(sumSq / n);
                    if (rms > maxPlayingRms) maxPlayingRms = rms;
                    echoGate.startBurst();
                    const decision = echoGate.push({ rms, aec: micEchoCancelled });
                    if (decision === "barge-in") {
                      // Provisional barge-in. The local gate can trip on the
                      // model's own speaker echo, so stop playback immediately
                      // to cut the feedback loop and forward the onset so a
                      // real user interrupt reaches the server. Mute the rest
                      // of this turn's audio while the server decides, but do
                      // NOT wipe the transcript / reset the turn here: the
                      // authoritative server `interrupted` event (onInterrupt)
                      // commits the full teardown. If it never comes, the
                      // auto-restore timer below un-mutes and the still-active
                      // turn resumes, instead of TTS being cut off and the
                      // running tool task being permanently overridden by a
                      // false self-interruption.
                      player?.stop();
                      modelAudioMuted = true;
                      setLiveState("listening");
                      dbg(`barge-in (provisional) rms=${rms.toFixed(3)}`);
                      session.sendAudio(scaled, rate);
                      clearProvisionalUnmute();
                      provisionalUnmuteTimer = setTimeout(() => {
                        provisionalUnmuteTimer = null;
                        if (!liveActiveRef.current) return;
                        modelAudioMuted = false;
                        dbg("barge-in not confirmed by server; restoring turn audio");
                      }, BARGE_CONFIRM_MS);
                    } else {
                      echoDropped++;
                      if (echoDropped === 1 || echoDropped % 50 === 0) {
                        dbg(`echo guard dropped=${echoDropped} rms=${rms.toFixed(3)}`);
                      }
                    }
                  }
                }
              if (liveActiveRef.current && (webMic || liveCaptureRef.current === cap)) {
                livePollRef.current = window.setTimeout(poll, 50);
              }
            };
            void poll();
          })();
        },
        onAudio: (pcm) => {
          lastModelAudioAt = Date.now();
          audioFrames++;
          audioSamples += pcm.length;
          if (audioFrames === 1 || audioFrames % 20 === 0) {
            dbg(`audio frames=${audioFrames} samples=${audioSamples}`);
          }
          if (liveActiveRef.current && !modelAudioMuted) player.play(pcm);
        },
        onInputTranscript: (text) => {
          liveInRef.current += text;
          setLiveText(liveInRef.current);
        },
        onOutputTranscript: (text) => {
          if (tagStream) {
            const parsed = tagStream.push(text);
            if (Object.keys(parsed.data).length) applyReplyData(parsed.data);
            liveOutRef.current += parsed.tokens;
          } else {
            liveOutRef.current += text;
          }
          setStreaming(liveOutRef.current);
        },
        onInterrupt: () => {
          dbg("interrupted");
          // Server-confirmed barge-in: cancel the provisional auto-restore and
          // commit the full turn teardown.
          clearProvisionalUnmute();
          modelAudioMuted = false;
          player.stop();
          liveOutRef.current = "";
          setStreaming("");
          setLiveState("listening");
          appliedReplyRef.current = {};
          if (kinds.length) tagStream = new StructuredStream(kinds);
        },
        onTurnComplete: () => {
          // The turn ended normally (or after a confirmed interrupt): no
          // provisional restore is pending.
          clearProvisionalUnmute();
          modelAudioMuted = false;
          dbg(`turnComplete in=${liveInRef.current.length} out=${liveOutRef.current.length} maxPlayingRms=${maxPlayingRms.toFixed(3)}`);
          maxPlayingRms = 0;
          const finalTags = tagStream?.getFinal();
          if (finalTags && Object.keys(finalTags).length) applyReplyData(finalTags);
          appliedReplyRef.current = {};
          if (kinds.length) tagStream = new StructuredStream(kinds);
          const user = liveInRef.current.trim();
          const out = liveOutRef.current.trim();
          liveInRef.current = "";
          liveOutRef.current = "";
          if (user) commitLive("user", user);
          if (out) commitLive("assistant", out);
          setLiveText("");
          setStreaming("");
        },
        onToolCall: async (calls) => {
          dbg(`toolCall ${calls.map((c) => c.name || "<unnamed>").join(",")}`);
          const responses: LiveFunctionResponse[] = [];
          // The Live API is server-driven: carry the current goal and an
          // explicit "decide the next tool" instruction in every response so
          // the model keeps chaining instead of answering after one call.
          const goal = liveInRef.current.trim() || lastUser;
          for (const c of calls) {
            if (!c.name) {
              responses.push({
                id: c.id,
                name: "unknown",
                response: { error: "tool call had no name" },
              });
              continue;
            }
            // Avatar shaping tool: apply emotion/motion, acknowledge, and
            // never route it to the MCP executor.
            if (reply && c.name === replyToolName(reply)) {
              applyReplyData(c.args);
              responses.push({
                id: c.id,
                name: c.name,
                response: { result: "applied" },
              });
              continue;
            }
            let result = "error";
            try {
              result = await withTimeout(
                execMcpCall(c.name, c.args, abort.signal),
                LIVE_TOOL_TIMEOUT_MS,
              );
            } catch (e) {
              result = `error: ${e instanceof Error ? e.message : String(e)}`;
            }
            // Function responses are text-only in Live: keep just the text of
            // a companion_media envelope instead of pasting megabytes of
            // base64 into the session.
            const media = parseToolMedia(result);
            const response: Record<string, unknown> = {
              result: truncateToolOutput(media ? media.text : result, 4000),
            };
            if (goal) response.goal = goal;
            response.next =
              "If the user's task is not complete, call the next tool now. Only answer once every requested action is done.";
            responses.push({ id: c.id, name: c.name, response });
          }
          session.sendToolResponse(responses);
        },
        onReconnecting: (attempt) => {
          dbg(`reconnecting attempt=${attempt}`);
        },
        onGoAway: (timeLeft) => {
          dbg(`goAway ${timeLeft ?? ""}`);
          setTurnNotice("Live session ended by the server — start a new one.");
          stopLive();
        },
        onClose: ({ code, reason }) => {
          dbg(`close code=${code} reason=${reason}`);
          if (!liveActiveRef.current) return;
          const detail = reason
            ? ` (${code}: ${reason})`
            : code && code !== 1000
              ? ` (code ${code})`
              : "";
          // Some Live models accept the session but only process text input
          // (gemini-4-live at time of writing): the mic streams fine and no
          // reply audio ever arrives.
          const heardNothing = micChunks > 20 && audioFrames === 0;
          setTurnNotice(
            (n) =>
              n ??
              (heardNothing
                ? "The Live model accepted the session but never answered your voice. Use a native-audio model (e.g. gemini-2.5-flash-native-audio-latest)."
                : `Live session closed${detail}.`),
          );
          stopLive();
        },
        onError: (e) => {
          dbg(`error ${e.message}`);
          setErr(e.message);
          stopLive();
        },
      },
    );
    liveRef.current = session;
    try {
      session.connect();
      dbg("socket connecting");
    } catch (e) {
      dbg(`connect failed: ${e instanceof Error ? e.message : String(e)}`);
      setErr(e instanceof Error ? e.message : String(e));
      stopLive();
    }
  }, [
    api,
    liveApi,
    persona,
    ctx,
    disarm,
    stopLive,
    stopStream,
    commitHistory,
    liveDebug,
    applyReplyData,
  ]);

  const toggleLive = useCallback(() => {
    if (liveActiveRef.current) stopLive();
    else void startLive();
  }, [stopLive, startLive]);

  // ─── Sessions (header popover; SessionList.tsx + chat-history.ts) ───
  // Every entry point stops an in-flight turn first: its reply would belong
  // to the transcript the user is leaving (runTurn/sendText guard the commit
  // path; stop() also drops the queued-send replay).

  // Reset the per-transcript transient UI when the active session changes.
  const resetTurnState = useCallback(() => {
    setStreaming("");
    setThinking("");
    setErr(null);
    lastUsageRef.current = null;
    setUsage(null);
    dismissAsk();
  }, [dismissAsk]);

  const startNewSession = useCallback(() => {
    setSessionsOpen(false);
    setConfirmDeleteId(null);
    stopRef.current();
    newChatSession();
    resetTurnState();
  }, [resetTurnState]);

  const switchSession = useCallback(
    (id: string) => {
      setSessionsOpen(false);
      setConfirmDeleteId(null);
      if (id === getActiveSessionId()) return;
      stopRef.current();
      switchChatSession(id);
      resetTurnState();
    },
    [resetTurnState],
  );

  const deleteSessionNow = useCallback(
    (id: string) => {
      setConfirmDeleteId(null);
      setSessionsOpen(false);
      if (id === getActiveSessionId()) {
        stopRef.current();
        resetTurnState();
      }
      deleteChatSession(id);
    },
    [resetTurnState],
  );

  // Sessions with messages confirm through the modal; empty ones (from a
  // "New chat" that never got a message) go immediately.
  const requestDeleteSession = useCallback(
    (id: string) => {
      const meta = sessionsRef.current.find((s) => s.id === id);
      if (meta && meta.msgCount > 0) {
        setSessionsOpen(false);
        setConfirmDeleteId(id);
      } else {
        deleteSessionNow(id);
      }
    },
    [deleteSessionNow],
  );

  // ask_user tool calls land here from the provider loop (net/ask-user
  // registry). The question is spoken through the normal token pipeline so
  // TTS says it; the options follow as their own sentence — a voice-only
  // user never sees the card buttons. Typing, voice, or an option button
  // resolves the turn. Silent cards (the fallback routed the model's own
  // question here, and the model just spoke it) show without re-speaking.
  useEffect(() => {
    const handler = (req: AskUserRequest) =>
      new Promise<string>((resolve) => {
        const owner = activeTurnRef.current;
        if (!owner || !ownsTurn(owner)) { resolve(""); return; }
        // Speak the question through the normal token pipeline so TTS says
        // it (silent cards skip this — the model already spoke its own
        // question in the streamed reply). The ask bubble below renders the
        // question, so the live bubble is then cleared: the question shows
        // exactly once, and answerAsk commits it to the transcript on
        // answer. onDone commits result.text, never this buffer, so the
        // model's intermediate step text stays ephemeral as before.
        if (!req.silent) onTokenRef.current?.(` ${req.question}`);
        if (streamRafRef.current) {
          cancelAnimationFrame(streamRafRef.current);
          streamRafRef.current = 0;
        }
        streamAccRef.current = "";
        setStreaming("");
        if (req.options?.length) {
          const opts = req.options;
          const spoken =
            opts.length === 1
              ? opts[0]
              : `${opts.slice(0, -1).join(", ")}, or ${opts[opts.length - 1]}`;
          onTokenRef.current?.(` Your options: ${spoken}.`);
        }
        const pending = { ...req, resolve, owner };
        pendingAskRef.current = pending;
        setPendingAsk(pending);
        if (askTimerRef.current !== null)
          window.clearTimeout(askTimerRef.current);
        askTimerRef.current = window.setTimeout(() => {
          askTimerRef.current = null;
          if (pendingAskRef.current?.owner === owner) answerAskRef.current("");
        }, ASK_TIMEOUT_MS);
      });
    setAskUserHandler(handler);
    return () => {
      clearAskUserHandler(handler);
      if (askTimerRef.current !== null) {
        window.clearTimeout(askTimerRef.current);
        askTimerRef.current = null;
      }
    };
  }, []);

  // Alarm announcements land in the transcript so they stay in context for
  // the next LLM turn. Both reminder plugins fire host-global namespaced
  // events (plugin:<id>:alarm-fired); the host events.ts used to fan both
  // out to core listeners.
  useEffect(() => {
    const offs: Array<() => void> = [];
    const onFired = (payload: unknown) => {
      const p = (payload ?? {}) as { label?: string; message?: string };
      const text =
        [p.label, p.message].filter(Boolean).join(" — ") ||
        "Your alarm is going off.";
      const entry: Msg = { role: "assistant", text: `⏰ ${text}` };
      commitHistory([...historyRef.current, entry]);
    };
    for (const channel of [
      "plugin:alarms:alarm-fired",
      "plugin:calendar:alarm-fired",
    ]) {
      tauriListen<unknown>(channel, onFired)
        .then((off) => offs.push(off))
        .catch(() => {});
    }
    return () => {
      for (const off of offs) off();
    };
  }, [commitHistory]);

  // Release the STT model memory once the mic stops for good (not on
  // restart). The pre-split voice plugin exposed no unload on the provider
  // surface, and the host command it invoked is gone since the plugin split;
  // the provider's own `stt.unload` route is not on the SDK service contract,
  // so this is a no-op until the SDK grows an unload method.
  const unloadSttIfIdle = useCallback(async () => {
    /* intentionally empty — see comment */
  }, []);

  // Shared provider turn: streams `wire` into TTS/chat and appends the final
  // assistant message to the live history when the turn completes.
  // `memoryContext` is the memory plugin's recall block for this turn (see
  // ./net/memory.ts); ""/undefined = no memory (plugin absent/disabled).
  const runTurn = useCallback(
    async (
      wire: ChatMessage[],
      memoryContext: string | undefined,
      turn: PanelTurn,
    ) => {
      if (!ownsTurn(turn)) return;
      const turnSessionId = turn.sessionId;
      // `turnSessionId` is the session the request belongs to (the caller
      // reads it from the store right after committing the user message): a
      // mid-turn switch must not land the reply in the new transcript (the
      // onDone guard below drops it).
      isSendingRef.current = true;
      setSending(true);
      setErr(null);
      setStreaming("");
      setThinking("");
      // The reply owner (e.g. the avatar engine) re-registers its shape when
      // its capabilities change; per-turn re-apply state starts clean.
      appliedReplyRef.current = {};
      streamAccRef.current = turn.partial;
      let thought = "";
      const flushStreaming = () => {
        streamRafRef.current = 0;
        if (ownsTurn(turn)) {
          setStreaming(streamAccRef.current);
        }
      };
      const flushThinking = () => {
        thinkingRafRef.current = 0;
        if (ownsTurn(turn)) setThinking(thought);
      };
      const finalizeCancelled = (info?: { backendMayContinue: boolean }) =>
        finishIncomplete(turn, "interrupted", undefined, info);
      await turn.client.chat(
        wire,
        {
          onToolObservation: async (event) => {
            if (!ownsTurn(turn))
              throw new DOMException("Turn aborted", "AbortError");
            cancelCheckpoint(turn);
            turn.checkpointDirty = false;
            turn.journalBarrier = true;
            const before = turn.record;
            const existing = before.tools.filter((t) => t.id !== event.id);
            const proposed = sanitizeTurnRecord({
              tools: [...existing, event],
              observationsOmitted: before.observationsOmitted,
            })!;
            commitHistory(pendingCheckpoint(historyRef.current, turn, proposed));
            try {
              try {
                await flushChatHistorySave();
              } catch (error) {
                // Retirement already finalized the acknowledged state.
                if (ownsTurn(turn))
                  commitHistory(pendingCheckpoint(historyRef.current, turn));
                throw error;
              }
              if (!ownsTurn(turn))
                throw new DOMException("Turn aborted", "AbortError");
              turn.record = proposed;
            } finally {
              turn.journalBarrier = false;
              scheduleCheckpoint(turn);
            }
          },
          onToken: (t) => {
            if (!ownsTurn(turn)) return;
            streamAccRef.current += t;
            turn.partial += t;
            turn.checkpointDirty = true;
            scheduleCheckpoint(turn);
            if (!streamRafRef.current) {
              streamRafRef.current = requestAnimationFrame(flushStreaming);
            }
            onStreamToken(t);
          },
          onThinking: (t) => {
            if (!ownsTurn(turn)) return;
            thought += t;
            if (!thinkingRafRef.current) {
              thinkingRafRef.current = requestAnimationFrame(flushThinking);
            }
          },
          onData: (data) => {
            if (ownsTurn(turn)) applyReplyData(data);
          },
          onUsage: (u) => {
            if (!ownsTurn(turn)) return;
            lastUsageRef.current = u;
            setUsage(u);
          },
          onDone: (full, reasoning) => {
            if (!ownsTurn(turn)) return;
            cancelCheckpoint(turn);
            turn.checkpointDirty = false;
            turn.finalized = true;
            dismissAsk();
            if (streamRafRef.current) {
              cancelAnimationFrame(streamRafRef.current);
              streamRafRef.current = 0;
            }
            if (thinkingRafRef.current) {
              cancelAnimationFrame(thinkingRafRef.current);
              thinkingRafRef.current = 0;
            }
            // Build from live history: an ask_user answer committed mid-turn
            // must survive into the final transcript (base is stale by then).
            // `reasoning` (thinking models) rides on the Msg so later turns
            // replay it — reasoning-requiring servers 400 without it.
            const updated: Msg[] = [
              ...historyRef.current.filter(
                (m) => !(m.pending && m.turnId === turn.id),
              ),
              {
                role: "assistant",
                text: full,
                turnId: turn.id,
                ...(reasoning ? { reasoning } : {}),
              },
            ];
            commitHistory(updated);
            setStreaming("");
            setThinking("");
            onStreamDone(full);
            // Keep the ownership slot busy through synchronous message
            // listeners: re-entrant sends queue instead of overtaking FIFO.
            ctx.events.emit("message", {
              role: "assistant",
              text: full,
              ts: Date.now(),
            });
            if (activeTurnRef.current !== turn) return;
            const queued = pendingQueueRef.current
              .splice(0)
              .filter((q) => q.sessionId === turnSessionId);
            activeTurnRef.current = null;
            isSendingRef.current = false;
            setSending(false);
            if (getActiveSessionId() !== turnSessionId) return;
            // Start one queued turn at a time; subsequent items are kept
            // behind it even when they contain attachments.
            pendingQueueRef.current.push(...queued.slice(1));
            if (queued[0])
              void sendTextRef.current(queued[0].text, queued[0].attachments);
          },
          onError: (e) => finishIncomplete(turn, "failed", e),
          onAbort: finalizeCancelled,
        },
        memoryContext,
      );
    },
    [
      ctx,
      ownsTurn,
      finishIncomplete,
      scheduleCheckpoint,
      onStreamToken,
      onStreamDone,
      commitHistory,
      dismissAsk,
    ],
  );

  const sendText = useCallback(
    async (text: string, attachments?: PendingAttachment[]) => {
      if (!text && !attachments?.length) return;
      // While a clarifying question is open, any typed message answers it
      // instead of starting a new turn.
      if (pendingAskRef.current) {
        setInput("");
        answerAskRef.current(text);
        return;
      }
      // Live session: typed text goes into the open Live socket instead of
      // starting a turn-based request. Attachments are not supported there.
      if (liveActiveRef.current) {
        const live = liveRef.current;
        if (!live || !text) return;
        livePlayerRef.current?.stop();
        live.sendText(text);
        setInput("");
        commitHistory([...historyRef.current, { role: "user", text }]);
        ctx.events.emit("message", { role: "user", text, ts: Date.now() });
        return;
      }
      // Sending consumes this input draft; late file reads cannot attach
      // themselves to a later queued goal in the same session.
      attachmentEpochRef.current++;
      if (isSendingRef.current || compactingRef.current) {
        pendingQueueRef.current.push({
          text,
          attachments,
          sessionId: getActiveSessionId(),
        });
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      isSendingRef.current = true;
      setSending(true);
      setErr(null);
      setTurnNotice(null);
      const turn: PanelTurn = {
        id: crypto.randomUUID(),
        record: { tools: [], toolContentRetained: false },
        sessionId: getActiveSessionId(),
        aborter: new AbortController(),
        client,
        finalized: false,
        partial: "",
      };
      activeTurnRef.current = turn;
      onStreamStart();
      setInput("");
      // Commit first so the bubble appears instantly; memory + compaction
      // happen between commit and turn.
      const prev = historyRef.current;
      const atts: Msg["attachments"] = attachments?.length
        ? attachments.map((a) => ({
            name: a.name,
            mime: a.mime,
            size: a.size,
            dataBase64: a.base64,
            ...(a.frames?.length ? { frames: a.frames } : {}),
          }))
        : undefined;
      const userMsg: Msg = {
        role: "user",
        text,
        turnId: turn.id,
        ...(atts ? { attachments: atts } : {}),
      };
      const next: Msg[] = [...prev, userMsg];
      commitHistory(pendingCheckpoint(next, turn));
      // The message belongs to the session active AFTER the commit — the store
      // auto-creates one when none exists, so read the id from the store
      // (synchronous) instead of render state (which lags until the re-render).
      const sendSessionId = getActiveSessionId();
      turn.sessionId = sendSessionId;
      // Memory plugin integration (see ./net/memory.ts): the capture event
      // lands in the memory plugin's vector store, and its recall block for
      // this message rides in the system prompt. Both degrade to no-ops when
      // the memory plugin is absent/disabled/unconfigured. Attachment bytes
      // don't cross the event — just names, so recall knows a file existed.
      const memoryText = atts?.length
        ? `${text}${text ? "\n" : ""}[attached: ${atts.map((a) => a.name).join(", ")}]`
        : text;
      ctx.events.emit("message", {
        role: "user",
        text: memoryText,
        ts: Date.now(),
      });
      try {
        const memoryContext = await fetchMemoryContext(memoryText);
        // The user switched sessions while the recall fetch was in flight: the
        // message already sits in its own session's transcript — don't continue
        // this turn (or a compact re-commit) into the new one.
        if (!ownsTurn(turn)) return;
        // Auto-compact (net/compact.ts): project this turn's context fill and,
        // at COMPACT_THRESHOLD of the configured window, summarize older
        // history first. Any failure just logs — the uncompacted wire still
        // goes out, chat never blocks on a summary. Attachments count at their
        // flat per-kind estimates (context.ts), not their base64 length.
        let base = prev;
        const attTokens = (atts ?? []).reduce(
          (k, a) =>
            k + attachmentTokenEstimate(a.mime, a.dataBase64 ?? "", a.frames),
          0,
        );
        const lastIn = lastUsageRef.current?.inputTokens ?? 0;
        const projected =
          lastIn > 0
            ? lastIn + estimateTokens(text) + attTokens
            : estimateContextTokens(
                buildWire(base),
                buildSystemPrompt(persona, memoryContext),
                memoryContext,
              ) +
              estimateTokens(text) +
              attTokens;
        if (
          api.autoCompact &&
          api.contextWindow > 0 &&
          projected / api.contextWindow >= COMPACT_THRESHOLD
        ) {
          const split = splitForCompact(base);
          if (split) {
            compactingRef.current = true;
            setCompacting(true);
            try {
              const summaryAbort = new AbortController();
              const forwardAbort = () => summaryAbort.abort();
              turn.aborter.signal.addEventListener("abort", forwardAbort, {
                once: true,
              });
              const summaryTimer = setTimeout(
                () => summaryAbort.abort(),
                COMPACT_TIMEOUT_MS,
              );
              let summary: string;
              try {
                summary = await turn.client.complete(
                  summarizeMessages(split.older),
                  summaryAbort.signal,
                );
              } finally {
                clearTimeout(summaryTimer);
                turn.aborter.signal.removeEventListener("abort", forwardAbort);
              }
              // Switched sessions while the summary was in flight: leave the
              // old transcript as it is (still uncompacted) instead of
              // re-committing its history into the new session.
              if (!ownsTurn(turn)) return;
              base = applyCompact(base, split, summary);
              // The old fill died with the summarized messages; the estimate
              // path takes over until the next server-reported usage.
              lastUsageRef.current = null;
              setUsage(null);
              // Re-commit so the transcript shows the compact marker ahead of
              // the new message.
              commitHistory(pendingCheckpoint([...base, userMsg], turn));
            } catch (e) {
              if (!ownsTurn(turn)) return;
              ctx.log.warn(
                `auto-compact failed (continuing uncompacted): ${
                  e instanceof Error ? e.message : String(e)
                }`,
              );
            } finally {
              if (ownsTurn(turn)) {
                compactingRef.current = false;
                setCompacting(false);
              }
            }
          }
        }
        if (!ownsTurn(turn)) return;
        await runTurn(buildWire([...base, userMsg]), memoryContext, turn);
      } catch (e) {
        if (ownsTurn(turn))
          finishIncomplete(
            turn,
            "failed",
            e instanceof Error ? e : new Error(String(e)),
          );
      }
    },
    [
      ctx,
      api,
      persona,
      runTurn,
      commitHistory,
      ownsTurn,
      finishIncomplete,
      onStreamStart,
    ],
  );

  /** Read picked/pasted files into pending chips; rejections surface in the
   *  chat error line. Accepted files join whatever is already pending. */
  const onFilesPicked = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      const epoch = attachmentEpochRef.current;
      const sessionId = getActiveSessionId();
      const queuedBytes = pending.reduce((n, a) => n + a.base64.length, 0);
      const { attachments, errors } = await readAttachments(files, queuedBytes);
      if (epoch !== attachmentEpochRef.current || sessionId !== getActiveSessionId()) return;
      setErr((e) => {
        const combined = [...(e ? [e] : []), ...errors].join(" · ");
        return combined || null;
      });
      if (attachments.length) setPending((p) => [...p, ...attachments]);
    },
    [pending],
  );

  const removePending = useCallback((id: string) => {
    setPending((p) => p.filter((a) => a.id !== id));
  }, []);

  const stop = useCallback(() => {
    if (liveActiveRef.current) {
      stopLive();
      return;
    }
    attachmentEpochRef.current++;
    pendingQueueRef.current.splice(0);
    const turn = activeTurnRef.current;
    if (turn && !turn.finalized) { finishIncomplete(turn, "interrupted"); return; }
    // A re-entrant session switch may arrive during completed-message
    // notification. Retire that completed owner without another boundary.
    if (turn) {
      turn.aborter.abort(); turn.client.cancel();
      activeTurnRef.current = null;
      isSendingRef.current = false; setSending(false);
    }
    stopStream();
    ctx.services.tts().stop();
  }, [ctx, stopStream, finishIncomplete, stopLive]);

  stopRef.current = stop;

  const sendTextRef = useRef(sendText);
  sendTextRef.current = sendText;

  const startStt = useCallback(
    async (mode: "manual" | "dormant") => {
      // Live owns the mic while it runs; don't start a second capture.
      if (liveActiveRef.current) return;
      await sttRef.current?.stop();
      sttRef.current = null;
      setLiveText("");
      const gate = mode === "dormant" ? wakeRef.current : "";
      const callbacks = {
        onLive: (text: string) => {
          if (suppressed()) return;
          if (gate && !armedRef.current) return;
          setLiveText(text);
        },
        onEnd: async (text: string) => {
          setLiveText("");
          if (suppressed()) {
            sttRef.current?.discardPending();
            return;
          }
          if (!sttRef.current?.shouldSend(text)) return;
          // A pending clarifying question takes any spoken input as its
          // answer, bypassing the wake-word gate: the avatar just asked, no
          // wake word needed.
          if (pendingAskRef.current) {
            answerAskRef.current(text);
            return;
          }
          if (!gate) {
            sendTextRef.current(text);
            return;
          }
          if (armedRef.current) {
            disarm();
            sendTextRef.current(text);
            await startStt("dormant");
            return;
          }
          const { matched, command } = extractWakeCommand(text, gate);
          if (!matched) return;
          if (command) {
            sendTextRef.current(command);
            await startStt("dormant");
          } else {
            arm();
          }
        },
        onError: (e: string) => setErr(e),
      };
      // Engine chosen at start time via the STT service so a Voice-tab switch
      // applies on the next mic session without a restart. No voice plugin =
      // no recognition; surface it instead of failing silently.
      const sttServiceInstance = ctx.services.stt();
      if (!sttServiceInstance) {
        setErr("STT plugin not installed — speech recognition unavailable");
        return;
      }
      const stt: SttEngine = sttServiceInstance.createEngine(
        sttProviderRef.current === "cloud" ? "cloud" : "local",
        callbacks.onLive,
        callbacks.onEnd,
        callbacks.onError,
      );
      stt.setBargeInListener((energy) => {
        void energy;
        if (!bargeInRef.current || !isSendingRef.current) return;
        const now = Date.now();
        if (now - speechStartRef.current < 800) return;
        if (now - lastBargeRef.current < 1200) return;
        lastBargeRef.current = now;
        stopRef.current();
      });
      sttRef.current = stt;
      try {
        setMicActive(true);
        await stt.start();
      } catch (e) {
        setErr(String(e));
        setMicActive(false);
        sttRef.current = null;
      }
    },
    [ctx, arm, disarm, suppressed],
  );

  useEffect(() => {
    disarm();
    if (!wakeRef.current) {
      (async () => {
        await sttRef.current?.stop();
        sttRef.current = null;
        setMicActive(false);
        setLiveText("");
        await unloadSttIfIdle();
      })();
      return;
    }
    // Respect an explicit user stop; the mic toggle re-enables dormant mode.
    if (micUserOffRef.current) return;
    startStt("dormant");
    return () => {
      sttRef.current?.stop();
      sttRef.current = null;
    };
  }, [wakeWord, startStt, disarm, unloadSttIfIdle]);

  const toggleMic = useCallback(async () => {
    if (liveActiveRef.current) {
      stopLive();
      return;
    }
    disarm();
    if (micActive) {
      // A click on the active mic must stop it in every mode. With a wake
      // word set, dormant listening must not auto-restart over the user.
      micUserOffRef.current = true;
      setMicActive(false);
      await sttRef.current?.stop();
      sttRef.current = null;
      setLiveText("");
      tauriEmit("mic-active-changed", false).catch(() => {});
      await unloadSttIfIdle();
    } else {
      micUserOffRef.current = false;
      await startStt(wakeRef.current ? "dormant" : "manual");
      if (!wakeRef.current) {
        tauriEmit("mic-active-changed", true).catch(() => {});
      }
    }
  }, [micActive, startStt, disarm, unloadSttIfIdle, stopLive]);

  // Speech availability follows the live service registry: disabling (or
  // removing) the stt plugin unregisters its provider, so stop an active
  // session cleanly instead of leaving the mic running with its button gone.
  const sttAvailable = !!ctx.services.stt();
  // Live has its own API settings now (endpoint/key checked at start), so
  // the button no longer depends on the chat provider; the mic is the
  // webview's echo-cancelled capture when available.
  const liveAvailable = true;
  useEffect(() => {
    if (sttAvailable || !micActive) return;
    micUserOffRef.current = true;
    setMicActive(false);
    void sttRef.current?.stop();
    sttRef.current = null;
    setLiveText("");
    tauriEmit("mic-active-changed", false).catch(() => {});
  }, [sttAvailable, micActive]);

  const toggleMicRef = useRef(toggleMic);
  toggleMicRef.current = toggleMic;
  const toggleLiveRef = useRef(toggleLive);
  toggleLiveRef.current = toggleLive;
  const lastLiveShortcutRef = useRef(0);
  // Host-global mic shortcut: the stt plugin's MicShortcutController owns the
  // OS registration and emits "mic-toggle" per press. With this panel
  // unmounted (chat plugin disabled) the controller runs a standalone capture
  // session instead — the presence flag below is how it hands off to us.
  useEffect(() => {
    let off: (() => void) | null = null;
    tauriListen("mic-toggle", () => {
      toggleMicRef.current();
    })
      .then((f) => {
        off = f;
      })
      .catch(() => {});
    return () => {
      off?.();
    };
  }, []);

  // Live conversation hotkey. The panel stays mounted while the chat box is
  // hidden (the host only sets display:none), so the OS shortcut keeps
  // working; unmount/teardown or a settings change releases/re-registers it.
  // A focused-window keydown fallback covers a failed global registration, and
  // the timestamp dedupes the two deliveries when both fire for one press.
  useEffect(() => {
    const shortcut = normalizeShortcut(liveApi.liveShortcut ?? DEFAULT_LIVE_SHORTCUT);
    if (!shortcut) return;

    let cancelled = false;
    let registered = false;

    const press = () => {
      const now = Date.now();
      if (now - lastLiveShortcutRef.current < LIVE_SHORTCUT_DEDUPE_MS) return;
      lastLiveShortcutRef.current = now;
      toggleLiveRef.current();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (shortcutFromEvent(e) !== shortcut) return;
      e.preventDefault();
      press();
    };

    window.addEventListener("keydown", onKeyDown, true);

    globalShortcutRegister(shortcut, (event: ShortcutEvent) => {
      if (event.state === "Pressed") press();
    })
      .then(() => {
        if (cancelled) {
          void globalShortcutUnregister(shortcut).catch(() => {});
        } else {
          registered = true;
        }
      })
      .catch((e) => {
        ctx.log.warn(
          `live shortcut registration failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      });

    return () => {
      cancelled = true;
      window.removeEventListener("keydown", onKeyDown, true);
      if (registered) {
        registered = false;
        void globalShortcutUnregister(shortcut).catch(() => {});
      }
    };
  }, [ctx, liveApi.liveShortcut]);

  // Announce panel presence for the mic shortcut handoff: the stt plugin's
  // MicShortcutOverlay reads this flag synchronously on every shortcut press
  // and stays hands-off while it is set — including while this panel is
  // hidden via the Chat box toggle (voice and mic keep working).
  useEffect(() => {
    try {
      localStorage.setItem(CHAT_PANEL_PRESENT_FLAG, "1");
    } catch {
      /* ignore */
    }
    return () => {
      try {
        localStorage.removeItem(CHAT_PANEL_PRESENT_FLAG);
      } catch {
        /* ignore */
      }
    };
  }, []);

  // Wake word + STT engine kind live updates: the settings window writes the
  // localStorage key; the DOM storage event fires here (different window,
  // same origin).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== "companion:stt") return;
      const stt = readSttSettings();
      setWakeWord(stt.wakeWord ?? "");
      sttProviderRef.current = stt.sttProvider ?? "local";
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Barge-in toggle live updates via the host-global "ui-prefs-changed"
  // event (the stt plugin's Voice Input section emits it on save).
  useEffect(() => {
    let off: (() => void) | null = null;
    tauriListen<{ bargeIn?: boolean }>("ui-prefs-changed", (p) => {
      setBargeInEnabled(p?.bargeIn !== false);
    })
      .then((f) => {
        off = f;
      })
      .catch(() => {});
    return () => {
      off?.();
    };
  }, []);

  // Keep the newest message in view: history, stream tokens, live transcript,
  // and errors all grow the tail of the list — as does a pending ask bubble.
  const msgsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = msgsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [history, streaming, thinking, liveText, err, pendingAsk]);

  const send = useCallback(() => {
    const text = input.trim();
    if (!text && !pending.length) return;
    // While a clarifying question is open, a typed message answers it;
    // pending chips stay for the next message instead of vanishing into
    // the answer (sendText drops attachments on that path — voice text
    // never carries any).
    if (pendingAskRef.current) {
      if (!text) return;
      setInput("");
      answerAskRef.current(text);
      return;
    }
    if (liveActiveRef.current) {
      // Live takes typed text; pending attachments stay queued for later.
      sendText(text);
      return;
    }
    setPending([]);
    sendText(text, pending);
  }, [input, pending, sendText]);

  const { ConfirmModal } = ctx.ui as Record<string, any>;

  // Mobile keyboards: this panel is the only layer allowed to move — the app
  // guard (ui/mobile-keyboard.ts) keeps the avatar canvases and the window
  // scroll pinned, so the panel must lift itself above the keyboard. The lift
  // is the keyboard height (layout height − visualViewport height),
  // deliberately IGNORING offsetTop so the panel sits in stable layout
  // coordinates and the browser never needs its focus-reveal pan (a pan would
  // drag the fixed avatar canvas with it and push the head off-screen).
  // Where the layout itself shrinks (Android, interactive-widget=
  // resizes-content) the lift is 0 and the CSS bottom gap already sits above
  // the keyboard; where only the visual viewport shrinks (iOS) the lift
  // carries the panel above it while the app guard resets the document pan.
  // Desktop webviews report height == innerHeight, making this a no-op.
  // `bottom` (not transform) keeps the fixed ConfirmModal viewport-anchored —
  // a transform would become its containing block. The +10px matches
  // .cp-root's resting bottom gap in styles.ts.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = rootRef.current;
    const vv = window.visualViewport;
    if (!el || !vv) return;
    const apply = () => {
      const kbHeight = Math.max(0, window.innerHeight - vv.height);
      el.style.bottom = kbHeight > 0 ? `${kbHeight + 10}px` : "";
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    window.addEventListener("resize", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      window.removeEventListener("resize", apply);
      el.style.bottom = "";
    };
  }, []);

  // Context usage indicator: server-reported fill of the last request when
  // available, otherwise a chars/4 estimate over system + wire (memory
  // block unknown at render time — display only; the send-time projection
  // in sendText uses the same numbers with the real recall block).
  const usedTokens =
    usage?.inputTokens ??
    estimateContextTokens(buildWire(history), buildSystemPrompt(persona), "");
  const ctxPct =
    api.contextWindow > 0
      ? Math.min(100, Math.round((usedTokens / api.contextWindow) * 100))
      : 0;
  const ctxWarn = ctxPct >= 60;
  const ctxHot = ctxPct >= Math.round(COMPACT_THRESHOLD * 100);
  // Picker button label: the active session's title, "Chat" with none.
  const activeTitle =
    sessions.find((s) => s.id === activeSessionId)?.title ?? "Chat";

  const [presentationVersion, setPresentationVersion] = useState(0);
  useEffect(() => {
    const changed = () => setPresentationVersion((v) => v + 1);
    const off = ctx.services.onProvidersChanged?.(changed);
    const stopSettings = tauriListen("settings-changed", changed);
    window.addEventListener("storage", changed);
    return () => {
      off?.();
      void stopSettings.then((unlisten) => unlisten()).catch(() => {});
      window.removeEventListener("storage", changed);
    };
  }, [ctx]);
  const normalizer = ctx.services.tts()?.normalizeVoiceTags;
  const replyContribution = getReplyContribution();
  const historicalBubbles = useMemo(
    () =>
      history.map((m, i) =>
        m.pending ? null : m.role === "system" ? (
          <div key={i} className="cp-compact-note" title={m.text}>
            ⚡ Earlier messages compacted into a summary — they stay here but are
            no longer sent
          </div>
        ) : m.completion && !m.text.trim() ? null : (
          <MessageBubble
            key={i}
            role={m.role}
            text={displayTagged(ctx, m.text)}
            attachments={m.attachments}
          />
        ),
      ),
    [
      history,
      ctx,
      normalizer,
      replyContribution,
      api,
      persona,
      presentationVersion,
    ],
  );

  return (
    <div className="cp-root" ref={rootRef}>
      <div className="cp-head">
        <button
          type="button"
          className="cp-head-title cp-sess-btn"
          onClick={() => setSessionsOpen((o) => !o)}
          title="Chat sessions"
          aria-label="Chat sessions"
          aria-expanded={sessionsOpen}
        >
          <span className="cp-sess-btn-label">{activeTitle}</span>
          <svg
            className="cp-sess-chevron"
            width="9"
            height="9"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        {history.length > 0 && (
          <span className="cp-head-count">{history.length}</span>
        )}
        {history.length > 0 && api.contextWindow > 0 && (
          <span
            className={`cp-ctx${ctxHot ? " cp-ctx-hot" : ctxWarn ? " cp-ctx-warn" : ""}`}
            title={`~${usedTokens.toLocaleString()} / ${api.contextWindow.toLocaleString()} tokens`}
          >
            <span className="cp-ctx-bar">
              <span className="cp-ctx-fill" style={{ width: `${ctxPct}%` }} />
            </span>
            {ctxPct}%
          </span>
        )}
        <span className="cp-head-spacer" />
        <button
          className="cp-clear"
          onClick={startNewSession}
          title="New chat"
          aria-label="New chat"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 5v14" />
            <path d="M5 12h14" />
          </svg>
        </button>
        <button
          className="cp-clear"
          onClick={() => requestDeleteSession(activeSessionId ?? "")}
          disabled={sending || !activeSessionId}
          title="Delete this chat"
          aria-label="Delete this chat"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 6h18" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
            <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
        </button>
      </div>
      {sessionsOpen && (
        <SessionList
          sessions={sessions}
          activeId={activeSessionId}
          onNew={startNewSession}
          onSwitch={switchSession}
          onDelete={requestDeleteSession}
          onClose={() => setSessionsOpen(false)}
        />
      )}
      {confirmDeleteId && (
        <ConfirmModal
          title="Delete chat?"
          message="Delete this conversation and its history? This cannot be undone."
          confirmLabel="Delete"
          onClose={() => setConfirmDeleteId(null)}
          onConfirm={() => {
            if (confirmDeleteId) deleteSessionNow(confirmDeleteId);
          }}
        />
      )}
      <div className="cp-msgs" ref={msgsRef}>
        {historicalBubbles}
        {sending && !streaming && !thinking && !pendingAsk && (
          <div className="cp-waiting">
            <span className="cp-live-dot" />
            <span>thinking…</span>
          </div>
        )}
        {compacting && (
          <div className="cp-waiting">
            <span className="cp-live-dot" />
            <span>compacting chat history…</span>
          </div>
        )}
        {thinking && (
          <div className="cp-msg cp-msg-assistant">
            <div className="cp-think">
              <div className="cp-think-label">
                {/* Keyed: element + expression children compile to a dynamic
                    array, and React warns for keyless elements in it. */}
                <span className="cp-think-dot" key="dot" />
                {streaming ? "reasoned" : "thinking"}
              </div>
              <div
                className={`cp-think-text${streaming ? "" : " cp-bubble-streaming"}`}
              >
                {thinking.length > 600 ? `…${thinking.slice(-600)}` : thinking}
              </div>
            </div>
          </div>
        )}
        {streaming && (
          <MessageBubble
            role="assistant"
            text={displayTagged(ctx, streaming)}
            streaming
          />
        )}
        {pendingAsk && (
          // The clarifying question renders as a normal assistant chat
          // bubble in the flow — options inside it, no separate card.
          <div className="cp-msg cp-msg-assistant">
            <div className="cp-bubble cp-bubble-assistant cp-ask">
              <div className="cp-ask-q">{pendingAsk.question}</div>
              {pendingAsk.options && pendingAsk.options.length > 0 && (
                <div className="cp-ask-opts">
                  {pendingAsk.options.map((o, i) => (
                    <button
                      key={`${i}-${o}`}
                      className="cp-ask-opt"
                      onClick={() => answerAsk(o)}
                    >
                      {o}
                    </button>
                  ))}
                </div>
              )}
              <div className="cp-ask-hint">
                type or say your answer
                {pendingAsk.options?.length ? " — or tap a choice" : ""} ·{" "}
                <button
                  key="skip"
                  className="cp-ask-skip"
                  onClick={() => answerAsk("")}
                >
                  skip
                </button>
              </div>
            </div>
          </div>
        )}
        {liveActive && (
          <div className="cp-live">
            <span className="cp-live-dot" />
            <span>
              {liveState === "connecting"
                ? "connecting live…"
                : liveState === "speaking"
                  ? "live · speaking…"
                  : "live · listening…"}
              {screenOn ? " · screen" : ""}
            </span>
          </div>
        )}
        {liveText && (
          <div className="cp-live">
            <span className="cp-live-dot" />
            <span>{liveText}</span>
          </div>
        )}
        {micActive && wakeRef.current && !liveText && (
          <div className="cp-wake">
            {armed ? "listening… go ahead" : `say “${wakeRef.current}”…`}
          </div>
        )}
        {err && <div className="cp-err">{err}</div>}
      </div>
      {turnNotice && <div className="cp-turn-notice" role="status">{turnNotice}</div>}
      <ChatInput
        value={input}
        onChange={setInput}
        onSend={send}
        onToggleMic={toggleMic}
        micActive={micActive}
        micAvailable={!!ctx.services.stt() && !liveActive}
        liveAvailable={liveAvailable}
        liveActive={liveActive}
        onToggleLive={toggleLive}
        liveShortcut={liveApi.liveShortcut ?? DEFAULT_LIVE_SHORTCUT}
        screenAvailable={liveActive}
        screenActive={screenOn}
        onToggleScreen={toggleScreen}
        sending={sending}
        onStop={stop}
        pending={pending}
        onFiles={onFilesPicked}
        onRemovePending={removePending}
      />
    </div>
  );
}
