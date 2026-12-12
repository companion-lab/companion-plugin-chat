// Gemini Live API client: one BidiGenerateContent WebSocket session.
//
// The session is stateful and long-lived (unlike the turn-based providers in
// ../providers): mic audio streams up as realtimeInput while model audio and
// transcripts stream down. ChatPanel owns the lifecycle, mic capture and
// playback; this class only speaks the wire protocol.

import {
  decodePcm16Base64,
  pcm16Base64,
  resampleLinear,
} from "./pcm";
import type {
  LiveCallbacks,
  LiveClientMessage,
  LiveFunctionResponse,
  LiveSetupOptions,
} from "./protocol";

/** Gemini's required input rate for live audio. */
export const LIVE_INPUT_RATE = 16_000;
/** Gemini's output rate for live audio. */
export const LIVE_OUTPUT_RATE = 24_000;

const WS_PATH =
  "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Build the Live WebSocket URL from the configured Gemini base URL:
 *  https→wss (http→ws), same host, key as the query parameter (webviews
 *  cannot set Authorization headers on WebSockets). */
export function liveWsUrl(baseUrl: string, apiKey: string): string {
  let host = "generativelanguage.googleapis.com";
  let scheme = "wss";
  try {
    const u = new URL(baseUrl);
    if (u.host) host = u.host;
    if (u.protocol === "http:" || u.protocol === "ws:") scheme = "ws";
  } catch {
    /* empty/invalid URL: keep the Gemini default */
  }
  return `${scheme}://${host}${WS_PATH}?key=${encodeURIComponent(apiKey)}`;
}

function setupMessage(opts: LiveSetupOptions): LiveClientMessage {
  const model = opts.model.replace(/^models\//, "");
  return {
    setup: {
      model: `models/${model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        ...(opts.voice
          ? {
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: opts.voice },
                },
              },
            }
          : {}),
      },
      ...(opts.systemInstruction
        ? { systemInstruction: { parts: [{ text: opts.systemInstruction }] } }
        : {}),
      ...(opts.tools?.length
        ? { tools: [{ functionDeclarations: opts.tools }] }
        : {}),
      ...(opts.inputTranscription === false ? {} : { inputAudioTranscription: {} }),
      ...(opts.outputTranscription === false ? {} : { outputAudioTranscription: {} }),
    },
  };
}

// Abnormal closure (no close frame): usually a transient network drop.
const ABNORMAL_CLOSE = 1006;
const MAX_RETRIES = 2;

export class LiveSession {
  private ws: WebSocket | null = null;
  private readyFlag = false;
  private closed = false;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Tool results produced while the socket was not open. */
  private pendingToolResponses: LiveFunctionResponse[] = [];

  constructor(
    private readonly opts: LiveSetupOptions,
    private readonly cb: LiveCallbacks = {},
  ) {}

  get ready(): boolean {
    return this.readyFlag;
  }

  connect(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = new WebSocket(this.opts.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => this.send(setupMessage(this.opts));
    ws.onmessage = (ev: MessageEvent) => {
      void this.handleFrame(ev.data as unknown);
    };
    ws.onerror = () => {
      this.cb.onError?.(new Error("Gemini Live connection error"));
    };
    ws.onclose = (ev: CloseEvent) => {
      this.readyFlag = false;
      this.ws = null;
      // A reconnected session is a fresh server session: results for calls
      // from the old one can never be matched, so drop them.
      this.pendingToolResponses = [];
      console.log(`[live] socket closed: ${ev.code} ${ev.reason ?? ""}`);
      if (!this.closed && ev.code === ABNORMAL_CLOSE && this.attempts < MAX_RETRIES) {
        this.attempts++;
        this.cb.onReconnecting?.(this.attempts);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (!this.closed) this.connect();
        }, 1500 * this.attempts);
        return;
      }
      this.cb.onClose?.({ code: ev.code, reason: ev.reason ?? "" });
    };
  }

  /** Stream one mic chunk (resampled to 16 kHz PCM16). No-op until ready. */
  sendAudio(samples: Float32Array, sampleRate: number): void {
    if (!this.readyFlag || !samples.length) return;
    const pcm = resampleLinear(samples, sampleRate, LIVE_INPUT_RATE);
    const data = pcm16Base64(pcm);
    if (!data) return;
    this.send({
      realtimeInput: {
        audio: { data, mimeType: `audio/pcm;rate=${LIVE_INPUT_RATE}` },
      },
    });
  }

  /** Send one image frame (screen/camera) as a JPEG blob. ~1 fps is the
   *  recommended cadence for continuous video. */
  sendVideo(dataBase64: string, mimeType = "image/jpeg"): void {
    if (!this.readyFlag || !dataBase64) return;
    this.send({ realtimeInput: { video: { data: dataBase64, mimeType } } });
  }

  /** Send a typed user turn. */
  sendText(text: string): void {
    const t = text.trim();
    if (!t || !this.readyFlag) return;
    this.send({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: t }] }],
        turnComplete: true,
      },
    });
  }

  /** Barge-in hook: the server's VAD owns interruption, so this only lets the
   *  caller clear local playback. Exists so calling it is always safe. */
  interrupt(): void {
    this.cb.onInterrupt?.();
  }

  sendToolResponse(responses: LiveFunctionResponse[]): void {
    if (!responses.length) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      // Never lose a result (the server would wait forever): keep it and
      // flush once the session is open again.
      this.pendingToolResponses.push(...responses);
      return;
    }
    this.send({ toolResponse: { functionResponses: responses } });
  }

  private flushPendingToolResponses(): void {
    if (!this.pendingToolResponses.length) return;
    const pending = this.pendingToolResponses.splice(0);
    this.send({ toolResponse: { functionResponses: pending } });
  }

  close(): void {
    this.closed = true;
    this.readyFlag = false;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }

  private send(msg: LiveClientMessage): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(msg));
  }

  private async handleFrame(data: unknown): Promise<void> {
    let text: string;
    if (typeof data === "string") {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = new TextDecoder().decode(data);
    } else if (typeof Blob !== "undefined" && data instanceof Blob) {
      text = await data.text();
    } else {
      return;
    }
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    // Error frames arrive before the server closes the socket in most
    // rejection cases (bad key, unknown model, invalid setup).
    if (msg.error) {
      const e = msg.error as { message?: string; status?: string; code?: number };
      const detail =
        e.message ?? e.status ?? (e.code ? `error ${e.code}` : "unknown error");
      console.error("[live] server error:", msg.error);
      this.cb.onError?.(new Error(`Gemini Live: ${detail}`));
      return;
    }
    if (msg.setupComplete) {
      this.readyFlag = true;
      this.attempts = 0;
      this.flushPendingToolResponses();
      this.cb.onReady?.();
      return;
    }
    if (msg.goAway) {
      this.cb.onGoAway?.(msg.goAway.timeLeft);
      return;
    }
    if (msg.toolCall?.functionCalls) {
      // Keep calls with a missing name: the caller must still answer them,
      // otherwise the server waits for a response that never comes.
      const calls = (msg.toolCall.functionCalls as any[])
        .filter((c) => c)
        .map((c) => ({
          id: String(c.id ?? ""),
          name: typeof c.name === "string" ? c.name : "",
          args: (c.args ?? {}) as Record<string, unknown>,
        }));
      if (calls.length) await this.cb.onToolCall?.(calls);
      return;
    }

    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.interrupted) this.cb.onInterrupt?.();
    for (const part of sc.modelTurn?.parts ?? []) {
      if (part?.thought === true) continue;
      if (part?.inlineData?.data) {
        this.cb.onAudio?.(decodePcm16Base64(part.inlineData.data));
      }
      if (typeof part?.text === "string" && part.text) {
        this.cb.onOutputTranscript?.(part.text);
      }
    }
    if (sc.inputTranscription?.text) {
      this.cb.onInputTranscript?.(sc.inputTranscription.text);
    }
    if (sc.outputTranscription?.text) {
      this.cb.onOutputTranscript?.(sc.outputTranscription.text);
    }
    if (sc.turnComplete) this.cb.onTurnComplete?.();
  }
}
