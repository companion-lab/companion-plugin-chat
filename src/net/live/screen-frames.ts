// Screen frames for the Live session, sourced from the vision plugin's
// `vision.capture` capability (base64 JPEG in the shared companion_media
// envelope). Polls at a low rate (~1 fps, what the Live API recommends for
// continuous video), skips empty/duplicate frames, and stops itself when the
// provider disappears or capture keeps failing.

import type { PluginContext } from "@companion-lab/plugin";

export type VisionCaptureMethods = {
  screen: (payload?: unknown) => Promise<unknown>;
  /** Optional (newer vision plugin): latest buffered frame, immediate. */
  latest?: (payload?: unknown) => Promise<unknown>;
  /** Optional: vision.status() with the screen stream config (fps/width). */
  screenConfig?: () => Promise<unknown>;
  /** Optional: stop the backend screen stream. */
  stopScreen?: () => Promise<unknown>;
};

export type VisionProvider = {
  pluginId: string;
  methods: VisionCaptureMethods;
};

/** Minimal slice of the capability registry, injectable for tests. */
export type VisionCaptureSource = {
  consume: () => VisionProvider | null;
  onChanged?: (listener: () => void) => () => void;
};

/** Wire the real capability registry (requires the "capabilities"
 *  permission; returns a source that resolves nothing without it). */
export function visionCaptureSource(ctx: PluginContext): VisionCaptureSource {
  const caps = ctx.capabilities;
  return {
    consume: () =>
      (caps?.consume<VisionCaptureMethods>("vision.capture") as
        | VisionProvider
        | undefined) ?? null,
    onChanged: caps?.onChanged
      ? (listener) => caps.onChanged!(listener)
      : undefined,
  };
}

export type ScreenFrameStreamOptions = {
  /** Frames forwarded per second. Live recommends ~1 for continuous video. */
  fps?: number;
  /** Downscale width requested from the vision backend. */
  maxWidth?: number;
  onFrame: (dataBase64: string, mimeType: string) => void;
  onError?: (message: string) => void;
  onDebug?: (message: string) => void;
};

type ParsedFrame = { data: string; mime: string; capturedAt: number };

/** `vision.capture.screen` returns { companion_media: { image: {...} } };
 *  `vision.get_screen_frame` returns the frame object directly (or
 *  { empty: true }). Accept both. */
export function parseScreenFrame(raw: unknown): ParsedFrame | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, any>;
  const frame = obj.companion_media?.image ?? obj;
  if (!frame || typeof frame !== "object" || frame.empty) return null;
  const data = frame.data_base64;
  if (typeof data !== "string" || !data) return null;
  return {
    data,
    mime: typeof frame.mime === "string" ? frame.mime : "image/jpeg",
    capturedAt: Number(frame.captured_at_ms ?? 0) || 0,
  };
}

// Consecutive poll failures tolerated before the stream gives up.
const MAX_POLL_ERRORS = 5;

export class ScreenFrameStream {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private inFlight = false;
  private lastCapturedAt = 0;
  private pollErrors = 0;
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly source: VisionCaptureSource,
    private readonly opts: ScreenFrameStreamOptions,
  ) {}

  get active(): boolean {
    return this.running;
  }

  private get intervalMs(): number {
    const fps = Math.min(10, Math.max(0.2, this.opts.fps ?? 1));
    return Math.round(1000 / fps);
  }

  async start(): Promise<void> {
    if (this.running) return;
    const provider = this.source.consume();
    if (!provider) {
      this.opts.onError?.("Screen sharing needs the Vision plugin");
      return;
    }
    this.running = true;
    this.pollErrors = 0;
    this.lastCapturedAt = 0;
    this.unsubscribe = this.source.onChanged?.(() => {
      if (this.source.consume()) return;
      this.stop();
      this.opts.onError?.("Vision plugin went away - screen sharing stopped");
    }) ?? null;
    try {
      // One capture keeps the backend screen stream alive and triggers the
      // macOS screen-recording prompt when it is not granted yet.
      await provider.methods.screen({
        max_width: this.opts.maxWidth ?? 1280,
        fps: this.opts.fps ?? 1,
        // Frames in display points: coordinates the model reads off the
        // video map 1:1 to the mouse tools' screen points.
        points: true,
      });
      this.opts.onDebug?.("screen stream started");
    } catch (e) {
      this.stop();
      this.opts.onError?.(
        `Screen capture failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    this.inFlight = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private schedule(delay = this.intervalMs): void {
    if (!this.running) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick();
    }, delay);
  }

  private async tick(): Promise<void> {
    this.timer = null;
    if (!this.running || this.inFlight) return;
    const provider = this.source.consume();
    if (!provider) {
      this.stop();
      return;
    }
    this.inFlight = true;
    try {
      const raw = provider.methods.latest
        ? await provider.methods.latest({})
        : await provider.methods.screen({
            max_width: this.opts.maxWidth ?? 1280,
            fps: this.opts.fps ?? 1,
            points: true,
          });
      this.pollErrors = 0;
      const frame = parseScreenFrame(raw);
      if (
        frame &&
        (frame.capturedAt === 0 || frame.capturedAt !== this.lastCapturedAt)
      ) {
        if (frame.capturedAt) this.lastCapturedAt = frame.capturedAt;
        this.opts.onFrame(frame.data, frame.mime);
      }
    } catch (e) {
      this.pollErrors++;
      this.opts.onDebug?.(
        `screen poll failed (${this.pollErrors}): ${e instanceof Error ? e.message : String(e)}`,
      );
      if (this.pollErrors >= MAX_POLL_ERRORS) {
        this.stop();
        this.opts.onError?.("Screen capture keeps failing - screen sharing stopped");
        return;
      }
    } finally {
      this.inFlight = false;
    }
    this.schedule();
  }
}
