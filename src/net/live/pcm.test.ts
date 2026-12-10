import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  bytesToBase64,
  decodePcm16Base64,
  floatToPcm16,
  pcm16Base64,
  pcm16ToFloat,
  resampleLinear,
} from "./pcm";

describe("pcm16 conversion", () => {
  it("round-trips float samples within 16-bit quantization", () => {
    const input = new Float32Array([0, 0.5, -0.5, 0.999, -0.999, 0.25]);
    const back = pcm16ToFloat(floatToPcm16(input));
    expect(back.length).toBe(input.length);
    for (let i = 0; i < input.length; i++) {
      expect(back[i]).toBeCloseTo(input[i], 3);
    }
  });

  it("clamps out-of-range input", () => {
    const pcm = floatToPcm16(new Float32Array([2, -2]));
    expect(pcm[0]).toBe(0x7fff);
    expect(pcm[1]).toBe(-0x8000);
  });
});

describe("base64", () => {
  it("round-trips bytes", () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 255, 42]);
    expect(Array.from(base64ToBytes(bytesToBase64(bytes)))).toEqual(
      Array.from(bytes),
    );
  });

  it("handles empty input", () => {
    expect(bytesToBase64(new Uint8Array(0))).toBe("");
    expect(base64ToBytes("").length).toBe(0);
  });

  it("encodes PCM16 payloads and decodes them back", () => {
    const samples = new Float32Array([0.1, -0.2, 0.3]);
    const decoded = decodePcm16Base64(pcm16Base64(samples));
    expect(decoded.length).toBe(3);
    expect(decoded[0]).toBeCloseTo(0.1, 3);
    expect(decoded[1]).toBeCloseTo(-0.2, 3);
  });
});

describe("resampleLinear", () => {
  it("returns the input untouched at the same rate", () => {
    const s = new Float32Array([1, 2, 3]);
    expect(resampleLinear(s, 16_000, 16_000)).toBe(s);
  });

  it("decimates 48 kHz to 16 kHz with the right length", () => {
    const input = new Float32Array(4800);
    const out = resampleLinear(input, 48_000, 16_000);
    expect(out.length).toBe(1600);
  });

  it("interpolates 16 kHz up to 48 kHz with the right length", () => {
    const input = new Float32Array(1600);
    const out = resampleLinear(input, 16_000, 48_000);
    expect(out.length).toBe(4800);
  });

  it("preserves a constant signal through box downsampling", () => {
    const input = new Float32Array(300).fill(0.5);
    const out = resampleLinear(input, 48_000, 16_000);
    for (const v of out) expect(v).toBeCloseTo(0.5, 6);
  });
});
