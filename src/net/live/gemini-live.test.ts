import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession, LIVE_INPUT_RATE, liveWsUrl } from "./gemini-live";
import type { LiveCallbacks } from "./protocol";
import { pcm16Base64 } from "./pcm";

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "bye" });
  }
  /** Simulate an abnormal drop (no close frame). */
  drop(code = 1006, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  message(data: unknown) {
    this.onmessage?.({ data });
  }
  json(): Array<Record<string, any>> {
    return this.sent.map((s) => JSON.parse(s));
  }
}

const base = () => (FakeWebSocket.instances[0] as FakeWebSocket);

function makeCallbacks(over: Partial<LiveCallbacks> = {}): LiveCallbacks {
  return {
    onReady: vi.fn(),
    onAudio: vi.fn(),
    onInputTranscript: vi.fn(),
    onOutputTranscript: vi.fn(),
    onInterrupt: vi.fn(),
    onToolCall: vi.fn(),
    onTurnComplete: vi.fn(),
    onGoAway: vi.fn(),
    onReconnecting: vi.fn(),
    onClose: vi.fn(),
    onError: vi.fn(),
    ...over,
  };
}

function connect(opts: Partial<ConstructorParameters<typeof LiveSession>[0]> = {}, cb = makeCallbacks()) {
  const session = new LiveSession(
    {
      url: "wss://example.test/ws?key=k",
      model: "gemini-2.5-flash-preview-native-audio-dialog",
      ...opts,
    },
    cb,
  );
  session.connect();
  return { session, cb };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("liveWsUrl", () => {
  it("derives wss from an https Gemini base URL", () => {
    expect(liveWsUrl("https://generativelanguage.googleapis.com", "abc")).toBe(
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=abc",
    );
  });

  it("keeps a custom host and downgrades http to ws", () => {
    const url = liveWsUrl("http://localhost:8080/v1beta", "k y");
    expect(url).toBe(
      "ws://localhost:8080/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=k%20y",
    );
  });

  it("falls back to the Gemini host for an empty URL", () => {
    expect(liveWsUrl("", "k")).toContain(
      "wss://generativelanguage.googleapis.com/",
    );
  });
});

describe("LiveSession setup", () => {
  it("sends setup on open with model, voice, prompt, tools and transcription", () => {
    connect({
      model: "models/gemini-live-x",
      voice: "Aoede",
      systemInstruction: "be nice",
      tools: [{ name: "t" }],
    });
    base().open();
    const [msg] = base().json();
    expect(msg.setup.model).toBe("models/gemini-live-x");
    expect(msg.setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    expect(
      msg.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig
        .voiceName,
    ).toBe("Aoede");
    expect(msg.setup.systemInstruction).toEqual({ parts: [{ text: "be nice" }] });
    expect(msg.setup.tools).toEqual([{ functionDeclarations: [{ name: "t" }] }]);
    expect(msg.setup.inputAudioTranscription).toEqual({});
    expect(msg.setup.outputAudioTranscription).toEqual({});
  });
});

describe("LiveSession messages", () => {
  it("marks ready on setupComplete", () => {
    const { cb } = connect();
    base().open();
    base().message(JSON.stringify({ setupComplete: {} }));
    expect(cb.onReady).toHaveBeenCalledTimes(1);
  });

  it("drops audio before ready and streams after", () => {
    const { session } = connect();
    base().open();
    session.sendAudio(new Float32Array(480), 48_000);
    expect(base().sent.length).toBe(1); // setup only

    base().message(JSON.stringify({ setupComplete: {} }));
    session.sendAudio(new Float32Array(480), 48_000);
    const audio = base().json()[1].realtimeInput.audio;
    expect(audio.mimeType).toBe(`audio/pcm;rate=${LIVE_INPUT_RATE}`);
    // 480 samples at 48k → 160 at 16k → 320 bytes PCM16.
    expect(atob(audio.data).length).toBe(320);
  });

  it("sends screen frames as realtimeInput.video blobs", () => {
    const { session } = connect();
    base().open();
    base().message(JSON.stringify({ setupComplete: {} }));
    session.sendVideo("aGVsbG8=");
    const last = base().json().at(-1)!;
    expect(last.realtimeInput.video).toEqual({
      data: "aGVsbG8=",
      mimeType: "image/jpeg",
    });
  });

  it("reconnects after an abnormal close before setup", () => {
    vi.useFakeTimers();
    const { cb } = connect();
    base().open();
    base().drop();
    expect(cb.onClose).not.toHaveBeenCalled();
    expect(cb.onReconnecting).toHaveBeenCalledWith(1);
    vi.advanceTimersByTime(1500);
    expect(FakeWebSocket.instances.length).toBe(2);
  });

  it("does not reconnect after a normal close", () => {
    const { cb } = connect();
    base().open();
    base().close();
    expect(cb.onReconnecting).not.toHaveBeenCalled();
    expect(cb.onClose).toHaveBeenCalled();
  });

  it("dispatches model audio, transcripts, interruption and turn completion", () => {
    const { cb } = connect();
    base().open();
    base().message(JSON.stringify({ setupComplete: {} }));

    const audio = pcm16Base64(new Float32Array([0.25, -0.25]));
    base().message(
      JSON.stringify({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: audio, mimeType: "audio/pcm;rate=24000" } }] },
          outputTranscription: { text: "hi" },
          inputTranscription: { text: "hey" },
        },
      }),
    );
    expect(cb.onInputTranscript).toHaveBeenCalledWith("hey");
    expect(cb.onOutputTranscript).toHaveBeenCalledWith("hi");
    const pcm = (cb.onAudio as ReturnType<typeof vi.fn>).mock.calls[0][0] as Float32Array;
    expect(pcm.length).toBe(2);
    expect(pcm[0]).toBeCloseTo(0.25, 3);

    base().message(JSON.stringify({ serverContent: { interrupted: true } }));
    expect(cb.onInterrupt).toHaveBeenCalledTimes(1);

    base().message(JSON.stringify({ serverContent: { turnComplete: true } }));
    expect(cb.onTurnComplete).toHaveBeenCalledTimes(1);
  });

  it("handles ArrayBuffer frames", () => {
    const { cb } = connect();
    base().open();
    const bytes = new TextEncoder().encode(JSON.stringify({ setupComplete: {} }));
    base().message(bytes.buffer);
    expect(cb.onReady).toHaveBeenCalledTimes(1);
  });

  it("forwards tool calls and echoes tool responses", () => {
    const { session, cb } = connect();
    base().open();
    base().message(JSON.stringify({ setupComplete: {} }));
    base().message(
      JSON.stringify({
        toolCall: {
          functionCalls: [{ id: "c1", name: "alarms__create", args: { at: "9" } }],
        },
      }),
    );
    expect(cb.onToolCall).toHaveBeenCalledWith([
      { id: "c1", name: "alarms__create", args: { at: "9" } },
    ]);

    session.sendToolResponse([
      { id: "c1", name: "alarms__create", response: { result: "ok" } },
    ]);
    const last = base().json().at(-1)!;
    expect(last.toolResponse.functionResponses[0]).toEqual({
      id: "c1",
      name: "alarms__create",
      response: { result: "ok" },
    });
  });

  it("sends typed text as a completed client turn", () => {
    const { session } = connect();
    base().open();
    base().message(JSON.stringify({ setupComplete: {} }));
    session.sendText("  hello  ");
    const last = base().json().at(-1)!;
    expect(last.clientContent).toEqual({
      turns: [{ role: "user", parts: [{ text: "hello" }] }],
      turnComplete: true,
    });
  });

  it("surfaces server error frames", () => {
    const { cb } = connect();
    base().open();
    base().message(
      JSON.stringify({ error: { message: "model not found", code: 404 } }),
    );
    const err = (cb.onError as ReturnType<typeof vi.fn>).mock.calls[0][0] as Error;
    expect(err.message).toContain("model not found");
  });

  it("reports goAway and close", () => {
    const { cb } = connect();
    base().open();
    base().message(JSON.stringify({ goAway: { timeLeft: "10s" } }));
    expect(cb.onGoAway).toHaveBeenCalledWith("10s");
    base().close();
    expect(cb.onClose).toHaveBeenCalledWith({ code: 1000, reason: "bye" });
  });
});
