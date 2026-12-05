import type { TurnPhase } from "./types";

/** Generic policy in milliseconds. Human wait has a separate finite bound;
 * model prefill is allowed to be silent and is not a stalled token stream. */
export type TurnDeadlinePolicy = {
  firstProgressMs: number;
  stalledStreamMs: number;
  toolOperationMs: number;
  humanWaitMs: number;
  activeTurnMs: number;
};
export const DEFAULT_TURN_DEADLINE_POLICY: Readonly<TurnDeadlinePolicy> = Object.freeze({
  firstProgressMs: 180_000,
  stalledStreamMs: 60_000,
  toolOperationMs: 300_000,
  // ask_user has its own 300s backstop; allow its normal skip result first.
  humanWaitMs: 330_000,
  activeTurnMs: 600_000,
});
export function deadlinePolicy(overrides: Partial<TurnDeadlinePolicy> = {}): TurnDeadlinePolicy {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides))
    throw new Error("Invalid turn deadline policy");
  for (const key of Object.keys(overrides))
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_TURN_DEADLINE_POLICY, key)) throw new Error(`Unknown turn deadline: ${key}`);
  const policy = { ...DEFAULT_TURN_DEADLINE_POLICY, ...overrides };
  for (const [key, value] of Object.entries(policy)) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647)
      throw new Error(`Invalid turn deadline: ${key}`);
  }
  return policy;
}
export class TurnTimeoutError extends Error {
  constructor(readonly phase: TurnPhase, kind: string) {
    super(`Turn time budget exhausted (${kind})${phase === "tool" ? "; backend work may continue until its own deadline" : ""}`);
    this.name = "TurnTimeoutError";
  }
}

/** Owns exactly two timers at most, with active computation paused only for
 * human wait. Disposal makes late provider progress/phase notifications inert. */
export class TurnDeadlineBudget {
  phase: TurnPhase = "model";
  private phaseTimer?: ReturnType<typeof setTimeout>;
  private activeTimer?: ReturnType<typeof setTimeout>;
  private activeUsed = 0;
  private humanUsed = 0;
  private activeSince = Date.now();
  private disposed = false;
  constructor(private policy: TurnDeadlinePolicy, private expire: (e: TurnTimeoutError) => void) {
    this.armActive();
    this.armPhase(policy.firstProgressMs, "first progress/prefill");
  }
  setPhase(phase: TurnPhase) {
    if (this.disposed) return;
    if (this.phase === "human" && phase === "human") return;
    if (this.phase !== "human") this.activeUsed += Date.now() - this.activeSince;
    else this.humanUsed += Date.now() - this.activeSince;
    this.phase = phase;
    this.activeSince = Date.now();
    clearTimeout(this.activeTimer);
    if (phase !== "human") this.armActive();
    this.armPhase(phase === "human" ? Math.max(0, this.policy.humanWaitMs - this.humanUsed) : phase === "tool" ? this.policy.toolOperationMs : this.policy.firstProgressMs,
      phase === "human" ? "human wait" : phase === "tool" ? "tool operation" : "first progress/prefill");
  }
  progress() {
    if (!this.disposed && this.phase === "model") this.armPhase(this.policy.stalledStreamMs, "stalled stream");
  }
  private armActive() {
    this.activeTimer = setTimeout(() => this.expireOnce("active turn"), Math.max(0, this.policy.activeTurnMs - this.activeUsed));
  }
  private armPhase(ms: number, kind: string) {
    clearTimeout(this.phaseTimer);
    this.phaseTimer = setTimeout(() => this.expireOnce(kind), ms);
  }
  private expireOnce(kind: string) {
    if (this.disposed) return;
    const e = new TurnTimeoutError(this.phase, kind);
    this.dispose();
    this.expire(e);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.phaseTimer);
    clearTimeout(this.activeTimer);
  }
}
