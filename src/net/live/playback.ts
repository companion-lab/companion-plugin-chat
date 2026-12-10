// WebAudio playback for Gemini Live model audio: schedules 24 kHz PCM chunks
// back-to-back, reports a smoothed RMS level for avatar visemes, and can cut
// everything instantly on barge-in.
//
// WKWebView quirks (same ones the TTS provider handles): an AudioContext that
// starts outside a user gesture may never leave "suspended", and after an idle
// or audio-route change it can sit in WebKit's non-standard "interrupted"
// state where nothing sounds and resume() may never settle. So: prime the
// context inside the click gesture, bound every resume(), and rebuild the
// graph when it still won't run.

const RESUME_TIMEOUT_MS = 2000;

const delay = (ms: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, ms));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error(`timed out after ${ms}ms`)),
      ms,
    );
    p.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export class LiveAudioPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private queue: Float32Array[] = [];
  private pumping = false;
  private nextStart = 0;
  private raf = 0;

  constructor(
    private readonly opts: {
      sampleRate?: number;
      volume?: number;
      onLevel?: (rms: number) => void;
      /** Diagnostic sink (persisted by the caller in the app). */
      onDebug?: (msg: string) => void;
    } = {},
  ) {}

  /** True while scheduled model audio has not finished playing. */
  get playing(): boolean {
    return this.sources.size > 0;
  }

  private debug(msg: string): void {
    this.opts.onDebug?.(`audio ${msg}`);
  }

  private ensure(): AudioContext {
    if (this.ctx) return this.ctx;
    const win = window as typeof window & {
      webkitAudioContext?: typeof AudioContext;
    };
    const Ctor = win.AudioContext ?? win.webkitAudioContext;
    if (!Ctor) throw new Error("WebAudio is not available in this webview");
    const ctx = new Ctor();
    const gain = ctx.createGain();
    gain.gain.value = this.opts.volume ?? 1;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    gain.connect(analyser);
    analyser.connect(ctx.destination);
    ctx.addEventListener?.("statechange", () => {
      this.debug(`ctx state -> ${ctx.state}`);
    });
    this.ctx = ctx;
    this.gain = gain;
    this.analyser = analyser;
    return ctx;
  }

  /** Create + resume the context now, while the click gesture is still on
   *  the stack. Call from the button handler, before any await. */
  prime(): void {
    try {
      const ctx = this.ensure();
      this.debug(`prime state=${ctx.state}`);
      if ((ctx.state as string) !== "running") {
        void ctx.resume().catch(() => {});
      }
    } catch (e) {
      this.debug(`prime failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Queue one chunk of decoded model audio (float, 24 kHz). */
  play(samples: Float32Array): void {
    if (!samples.length) return;
    this.queue.push(samples);
    if (!this.pumping) void this.pump();
  }

  /** Barge-in / interrupt: drop queued and scheduled audio immediately. */
  stop(): void {
    this.queue = [];
    for (const src of this.sources) {
      try {
        src.stop();
      } catch {
        /* already ended */
      }
    }
    this.sources.clear();
    this.nextStart = 0;
    this.stopMeter();
    this.opts.onLevel?.(0);
  }

  dispose(): void {
    this.stop();
    const ctx = this.ctx;
    this.ctx = null;
    this.gain = null;
    this.analyser = null;
    void ctx?.close().catch(() => {});
  }

  // One pump at a time keeps chunk order stable while the context is being
  // resumed/rebuilt between arrivals.
  private async pump(): Promise<void> {
    this.pumping = true;
    try {
      const ctx = await this.ensureRunning();
      while (this.queue.length && this.ctx === ctx) {
        this.schedule(ctx, this.queue.shift()!);
      }
    } finally {
      this.pumping = false;
    }
    if (this.queue.length) void this.pump();
  }

  private async ensureRunning(): Promise<AudioContext> {
    let ctx = this.ensure();
    if ((ctx.state as string) === "running") return ctx;
    const before = ctx.state as string;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await delay(250);
      try {
        await withTimeout(ctx.resume(), RESUME_TIMEOUT_MS);
      } catch (e) {
        this.debug(
          `resume failed from ${before}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      if ((ctx.state as string) === "running") {
        this.debug(`resumed from ${before}`);
        return ctx;
      }
    }
    this.debug(`ctx stuck in ${ctx.state} - rebuilding`);
    this.rebuild();
    ctx = this.ctx!;
    try {
      await withTimeout(ctx.resume(), RESUME_TIMEOUT_MS);
    } catch {
      /* play anyway; diagnostics record the state */
    }
    this.debug(`rebuilt state=${ctx.state}`);
    return ctx;
  }

  private rebuild(): void {
    const old = this.ctx;
    this.ctx = null;
    this.gain = null;
    this.analyser = null;
    this.sources.clear();
    this.nextStart = 0;
    try {
      void old?.close();
    } catch {
      /* already closed */
    }
  }

  private schedule(ctx: AudioContext, samples: Float32Array): void {
    const buffer = ctx.createBuffer(
      1,
      samples.length,
      this.opts.sampleRate ?? 24_000,
    );
    buffer.copyToChannel(samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.gain!);
    // Small lead so a burst schedules contiguously instead of racing the
    // clock; late chunks just start a little later.
    const at = Math.max(ctx.currentTime + 0.02, this.nextStart);
    src.start(at);
    this.nextStart = at + buffer.duration;
    this.sources.add(src);
    src.onended = () => {
      this.sources.delete(src);
      if (!this.sources.size) {
        this.stopMeter();
        this.opts.onLevel?.(0);
      }
    };
    this.startMeter();
  }

  private startMeter(): void {
    if (this.raf || !this.analyser) return;
    const analyser = this.analyser;
    const data = new Float32Array(analyser.fftSize);
    const tick = () => {
      if (!this.sources.size) {
        this.raf = 0;
        return;
      }
      analyser.getFloatTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      this.opts.onLevel?.(Math.sqrt(sum / data.length));
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  private stopMeter(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }
}
