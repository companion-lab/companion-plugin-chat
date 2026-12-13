// Echo / barge-in decision for mic chunks captured while the Live model speaks.
//
// The mic is usually native capture without hardware echo cancellation, so the
// model's own voice comes back through the speakers. While playback is active,
// chunks are treated as echo and not sent; the threshold adapts to the observed
// echo level (with a floor) and sustained louder speech counts as the user
// interrupting.
//
// Browser AEC, when the webview actually provides it, lowers the residual echo,
// so the thresholds can be tighter -- but it is never trusted blindly: a
// claimed-but-ineffective canceller must not let the model hear itself and
// interrupt its own turn.

export type EchoGateChunk = {
  /** RMS of the mic chunk. */
  rms: number;
  /** Whether the webview reported browser echo cancellation as active. */
  aec: boolean;
};

export type EchoGateDecision = "send" | "drop" | "barge-in";

// The echo estimate decays slowly and is pulled back up by every chunk that
// looks like echo, so a volume change mid-turn raises the threshold instead of
// triggering barge-in forever.
const DECAY = 0.99;
// Chunks after playback starts used to calibrate the echo level, not to
// interrupt (the first frames of the model's own voice are not the user).
const WARMUP_CHUNKS = 6;
const FLOOR = 0.04;
const FLOOR_AEC = 0.02;
const FACTOR = 2.5;
const FACTOR_AEC = 1.8;
// Sustained chunks above the threshold before the user counts as barging in
// (~150 ms at the 50 ms poll cadence).
const BARGE_CHUNKS = 3;
const BARGE_CHUNKS_AEC = 2;

export class EchoGate {
  private echoMax = 0;
  private warmup = 0;
  private loudStreak = 0;
  private active = false;

  /** Playback (or its holdoff) started: calibrate a fresh echo baseline. */
  startBurst(): void {
    if (this.active) return;
    this.active = true;
    this.echoMax = 0;
    this.warmup = 0;
    this.loudStreak = 0;
  }

  /** Playback ended: the next chunk is sent unconditionally. */
  endBurst(): void {
    this.active = false;
    this.echoMax = 0;
    this.warmup = 0;
    this.loudStreak = 0;
  }

  push(chunk: EchoGateChunk): EchoGateDecision {
    if (!this.active) return "send";
    if (this.warmup < WARMUP_CHUNKS) {
      this.warmup++;
      this.echoMax = Math.max(this.echoMax, chunk.rms);
      return "drop";
    }
    const threshold = Math.max(
      chunk.aec ? FLOOR_AEC : FLOOR,
      this.echoMax * (chunk.aec ? FACTOR_AEC : FACTOR),
    );
    if (chunk.rms > threshold) {
      this.loudStreak++;
      if (this.loudStreak >= (chunk.aec ? BARGE_CHUNKS_AEC : BARGE_CHUNKS)) {
        this.loudStreak = 0;
        return "barge-in";
      }
      return "drop";
    }
    this.loudStreak = 0;
    this.echoMax = Math.max(this.echoMax * DECAY, chunk.rms);
    return "drop";
  }
}
