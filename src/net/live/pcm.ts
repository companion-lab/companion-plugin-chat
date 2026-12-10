// PCM helpers for the Gemini Live session: the wire carries base64-encoded
// 16-bit mono little-endian PCM (16 kHz up, 24 kHz down), while capture and
// playback work in Float32.

/** Float [-1, 1] → signed 16-bit PCM. */
export function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/** Signed 16-bit PCM → Float [-1, 1]. */
export function pcm16ToFloat(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    out[i] = pcm[i] < 0 ? pcm[i] / 0x8000 : pcm[i] / 0x7fff;
  }
  return out;
}

/** Bytes → base64, chunked so large buffers never blow the argument limit. */
export function bytesToBase64(bytes: Uint8Array): string {
  if (!bytes.length) return "";
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Float samples → base64 PCM16 (the Live mediaChunk payload). */
export function pcm16Base64(samples: Float32Array): string {
  const pcm = floatToPcm16(samples);
  return bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
}

/** Base64 PCM16 → Float samples (model audio). */
export function decodePcm16Base64(b64: string): Float32Array {
  const bytes = base64ToBytes(b64);
  // The byte array may be unaligned; copy into an aligned buffer first.
  const aligned = new Uint8Array(bytes.length - (bytes.length % 2));
  aligned.set(bytes.subarray(0, aligned.length));
  return pcm16ToFloat(new Int16Array(aligned.buffer));
}

/** Resample mono float audio. Downsampling box-averages each output window
 *  (cheap low-pass, good enough for speech), upsampling interpolates
 *  linearly. Same rate returns the input untouched. */
export function resampleLinear(
  samples: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (!samples.length || fromRate <= 0 || toRate <= 0 || fromRate === toRate) {
    return samples;
  }
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  if (ratio > 1) {
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let n = 0;
      for (let j = start; j < end; j++) {
        sum += samples[j];
        n++;
      }
      out[i] = n ? sum / n : samples[start] ?? 0;
    }
  } else {
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const a = samples[i0] ?? 0;
      const b = samples[Math.min(samples.length - 1, i0 + 1)] ?? a;
      out[i] = a + (b - a) * frac;
    }
  }
  return out;
}
