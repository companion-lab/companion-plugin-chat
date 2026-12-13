// Live microphone source.
//
// The native STT capture (cpal) has no echo cancellation, so the model's own
// voice comes back through the speakers and can make it answer itself. The
// webview's getUserMedia can enable the browser's echo canceller, which uses
// this page's audio output (our Live playback) as the reference. Even then the
// echo gate (echo-gate.ts) decides what is forwarded -- a webview may report
// cancellation as active without actually cancelling -- but a real canceller
// leaves a low enough residual that quieter speech counts as a barge-in.
//
// Falls back to null when the webview has no mediaDevices / no mic, and the
// caller keeps using the native capture (with its echo guard).

export type LiveMic = {
  /** Capture rate (the AudioContext rate; the sender resamples to 16 kHz). */
  sampleRate: number;
  /** Whether the browser's echo cancellation is actually active. */
  echoCancelled: boolean;
  /** Drain buffered mono float samples (empty array when none). */
  take: () => Promise<Float32Array>;
  stop: () => Promise<void>;
};

const MAX_BUFFERED_CHUNKS = 50; // ~2 s at ScriptProcessor's 2048 frames

export async function openWebviewMic(): Promise<LiveMic | null> {
  const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  if (!md?.getUserMedia) return null;

  const stream = await md.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });

  const win = window as typeof window & {
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = win.AudioContext ?? win.webkitAudioContext;
  if (!Ctor) {
    for (const track of stream.getTracks()) track.stop();
    return null;
  }

  const ctx = new Ctor();
  await ctx.resume().catch(() => {});
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor is deprecated but universally supported (WKWebView
  // included) and needs no worklet module URL.
  const processor = ctx.createScriptProcessor(2048, 1, 1);
  const chunks: Float32Array[] = [];
  processor.onaudioprocess = (e) => {
    chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    if (chunks.length > MAX_BUFFERED_CHUNKS) chunks.shift();
  };
  // A processor only runs while connected to the destination; a zero gain
  // keeps the mic from being played back into the speakers.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  source.connect(processor);
  processor.connect(sink);
  sink.connect(ctx.destination);

  const track = stream.getAudioTracks()[0];
  const settings = track?.getSettings?.() as { echoCancellation?: boolean } | undefined;

  return {
    sampleRate: ctx.sampleRate,
    echoCancelled: settings?.echoCancellation === true,
    take: async () => {
      if (!chunks.length) return new Float32Array(0);
      const parts = chunks.splice(0);
      let len = 0;
      for (const p of parts) len += p.length;
      const out = new Float32Array(len);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    },
    stop: async () => {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
        source.disconnect();
        sink.disconnect();
      } catch {
        /* already disconnected */
      }
      for (const t of stream.getTracks()) t.stop();
      await ctx.close().catch(() => {});
    },
  };
}

/** Bound the permission prompt: resolve null after `ms` and stop a mic that
 *  arrives late, so the caller can fall back to native capture. */
export async function openWebviewMicWithTimeout(
  ms: number,
): Promise<LiveMic | null> {
  let timedOut = false;
  const mic = openWebviewMic();
  const timeout = new Promise<null>((resolve) => {
    setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, ms);
  });
  const result = await Promise.race([mic, timeout]);
  if (timedOut) {
    void mic.then((late) => late?.stop()).catch(() => {});
    return null;
  }
  return result;
}
