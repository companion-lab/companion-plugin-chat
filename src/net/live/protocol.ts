// Wire shapes for the Gemini Live API (BidiGenerateContent, v1beta). Only the
// fields this client reads/writes are typed; the API carries more.

export type LiveFunctionCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
};

export type LiveFunctionResponse = {
  id: string;
  name: string;
  response: Record<string, unknown>;
};

export type LiveSetupOptions = {
  /** Full WebSocket URL including the auth query parameter. */
  url: string;
  /** Live-capable model id, e.g. gemini-2.5-flash-preview-native-audio-dialog. */
  model: string;
  /** Prebuilt voice name (Aoede, Puck, Kore, …). */
  voice?: string;
  systemInstruction?: string;
  /** Gemini function declarations (from toGeminiDeclarations). */
  tools?: unknown[];
  /** Enable input/output transcription (defaults true). */
  inputTranscription?: boolean;
  outputTranscription?: boolean;
};

export type LiveCallbacks = {
  /** setupComplete arrived: the session accepts audio and text. */
  onReady?: () => void;
  /** Model audio: 24 kHz PCM16 decoded to float. */
  onAudio?: (pcm: Float32Array) => void;
  /** Incremental transcription of what the user said. */
  onInputTranscript?: (text: string) => void;
  /** Incremental transcription of the model's spoken reply. */
  onOutputTranscript?: (text: string) => void;
  /** The model was interrupted (barge-in): stop playback now. */
  onInterrupt?: () => void;
  onToolCall?: (calls: LiveFunctionCall[]) => void | Promise<void>;
  /** The model finished a turn (audio + transcripts complete). */
  onTurnComplete?: () => void;
  /** The server will close the session soon (time limit). */
  onGoAway?: (timeLeft?: string) => void;
  /** The socket dropped abnormally (1006) and is being reopened. */
  onReconnecting?: (attempt: number) => void;
  onClose?: (info: { code: number; reason: string }) => void;
  onError?: (err: Error) => void;
};

/** Client → server messages this session sends. */
export type LiveClientMessage =
  | { setup: Record<string, unknown> }
  | {
      // Documented shape (BidiGenerateContentRealtimeInput): one audio Blob.
      realtimeInput: { audio: { data: string; mimeType: string } };
    }
  | {
      // Screen frames ride the same realtimeInput channel as image blobs
      // (JPEG, ~1 fps for continuous video).
      realtimeInput: { video: { data: string; mimeType: string } };
    }
  | {
      clientContent: {
        turns: Array<{ role: "user"; parts: Array<{ text: string }> }>;
        turnComplete: boolean;
      };
    }
  | { toolResponse: { functionResponses: LiveFunctionResponse[] } };
