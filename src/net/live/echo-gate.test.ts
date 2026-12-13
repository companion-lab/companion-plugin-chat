import { describe, expect, it } from "vitest";
import { EchoGate } from "./echo-gate";

const warmup = (gate: EchoGate, rms: number, aec: boolean) => {
  for (let i = 0; i < 6; i++) gate.push({ rms, aec });
};

describe("EchoGate", () => {
  it("sends everything while no playback burst is active", () => {
    const gate = new EchoGate();
    expect(gate.push({ rms: 0.5, aec: false })).toBe("send");
    expect(gate.push({ rms: 0.5, aec: true })).toBe("send");
  });

  it("drops warmup chunks even when they are loud", () => {
    const gate = new EchoGate();
    gate.startBurst();
    for (let i = 0; i < 6; i++) {
      expect(gate.push({ rms: 0.5, aec: false })).toBe("drop");
    }
  });

  it("keeps dropping steady speaker echo after warmup", () => {
    const gate = new EchoGate();
    gate.startBurst();
    warmup(gate, 0.016, false);
    for (let i = 0; i < 50; i++) {
      expect(gate.push({ rms: 0.016, aec: false })).toBe("drop");
    }
  });

  it("tracks a louder echo instead of barging in on it", () => {
    const gate = new EchoGate();
    gate.startBurst();
    warmup(gate, 0.016, false);
    // Above the initial threshold but still plausibly echo: the estimate must
    // rise with it, so the next chunks are compared against the new level.
    expect(gate.push({ rms: 0.035, aec: false })).toBe("drop");
    expect(gate.push({ rms: 0.035, aec: false })).toBe("drop");
    expect(gate.push({ rms: 0.035, aec: false })).toBe("drop");
  });

  it("barges in after sustained speech above the threshold", () => {
    const gate = new EchoGate();
    gate.startBurst();
    warmup(gate, 0.016, false);
    expect(gate.push({ rms: 0.3, aec: false })).toBe("drop");
    expect(gate.push({ rms: 0.3, aec: false })).toBe("drop");
    expect(gate.push({ rms: 0.3, aec: false })).toBe("barge-in");
  });

  it("resets the loud streak when the level falls back to echo", () => {
    const gate = new EchoGate();
    gate.startBurst();
    warmup(gate, 0.016, false);
    gate.push({ rms: 0.3, aec: false });
    gate.push({ rms: 0.3, aec: false });
    gate.push({ rms: 0.016, aec: false });
    expect(gate.push({ rms: 0.3, aec: false })).toBe("drop");
    expect(gate.push({ rms: 0.3, aec: false })).toBe("drop");
  });

  it("is more sensitive with browser AEC, which lowers the residual echo", () => {
    const noAec = new EchoGate();
    const aec = new EchoGate();
    noAec.startBurst();
    aec.startBurst();
    for (let i = 0; i < 6; i++) {
      noAec.push({ rms: 0.016, aec: false });
      aec.push({ rms: 0.016, aec: true });
    }
    expect(noAec.push({ rms: 0.035, aec: false })).toBe("drop");
    expect(aec.push({ rms: 0.035, aec: true })).toBe("drop");
    expect(noAec.push({ rms: 0.035, aec: false })).toBe("drop");
    expect(aec.push({ rms: 0.035, aec: true })).toBe("barge-in");
  });

  it("sends again after the burst ends", () => {
    const gate = new EchoGate();
    gate.startBurst();
    gate.push({ rms: 0.016, aec: false });
    gate.endBurst();
    expect(gate.push({ rms: 0.5, aec: false })).toBe("send");
  });
});
