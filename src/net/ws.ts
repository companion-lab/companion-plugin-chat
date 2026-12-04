// Provider router adapted from the host: owns one chat turn and its phase
// deadlines. Reply data stays generic through ./types.

import type { ChatMessage } from "./protocol";
import { TurnDeadlineBudget, deadlinePolicy, type TurnDeadlinePolicy } from "./deadlines";
import type { ProviderUsage } from "./types";
import type { Provider, ProviderConfig, ProviderKind } from "./providers";
import { createProvider } from "./providers";

export type ClientEvents = {
  onToken: (text: string) => void;
  /** Reasoning deltas from thinking models; display only, never spoken. */
  onThinking?: (t: string) => void;
  /** Structured reply fields (e.g. emotion/motion from the avatar engine's
   *  reply contribution). Fired mid-stream as inline tags resolve, then once
   *  more with the final record — the consumer dedups per key. */
  onData: (data: Record<string, unknown>) => void;
  onDone: (fullText: string) => void;
  onError: (e: Error) => void;
  /** Fired instead of onDone/onError when cancel() aborts the stream. */
  onAbort?: (info: { backendMayContinue: boolean }) => void;
  onMcpCalls?: (calls: string[]) => void;
  /** Token usage of the final (largest) request of the turn — the real
   *  context fill the auto-compact trigger and the header indicator read.
   *  Absent when the server reports no usage. */
  onUsage?: (u: ProviderUsage) => void;
};


export class RouterClient {
  private provider: Provider;
  private generation = 0;
  private aborter: AbortController | null = null;
  private budget: TurnDeadlineBudget | null = null;
  private deadlines: TurnDeadlinePolicy;

  constructor(
    kind: ProviderKind,
    url: string,
    apiKey: string,
    model: string,
    persona?: ProviderConfig["persona"],
    toolBudget?: ProviderConfig["toolBudget"],
    deadlines?: Partial<TurnDeadlinePolicy>,
  ) {
    this.provider = createProvider(kind, { url, apiKey, model, persona, toolBudget });
    this.deadlines = deadlinePolicy(deadlines);
  }

  cancel() {
    const info = { backendMayContinue: this.budget?.phase === "tool" };
    this.aborter?.abort();
    return info;
  }

  get active(): boolean {
    return this.aborter !== null;
  }

  /** `memoryContext` is the memory plugin's recall block for this turn (see
   *  net/memory.ts); ""/undefined = no memory. Threaded into the provider
   *  request so it lands in the system prompt, not as a wire message. */
  async chat(messages: ChatMessage[], h: ClientEvents, memoryContext?: string) {
    const generation = ++this.generation;
    this.cancel();
    // Cancellation callbacks may synchronously start a newer turn.
    if (this.generation !== generation) return;
    const ac = new AbortController();
    this.aborter = ac;
    let settled = false;
    let timeoutError: Error | undefined;
    let rejectAbort: (e: Error) => void = () => {};
    const current = () => !settled && this.aborter === ac;
    const budget = new TurnDeadlineBudget(this.deadlines, (error) => {
      timeoutError = error;
      ac.abort();
    });
    this.budget = budget;
    const cleanup = () => {
      budget.dispose();
      ac.signal.removeEventListener("abort", onAbort);
      if (this.aborter === ac) { this.aborter = null; this.budget = null; }
    };
    const settle = (notify: () => void) => {
      if (!current()) return;
      settled = true;
      cleanup();
      notify();
    };
    const onAbort = () => {
      const info = { backendMayContinue: budget.phase === "tool" };
      const e = timeoutError ?? new DOMException("Turn aborted", "AbortError");
      rejectAbort(e);
      settle(() => timeoutError ? h.onError(timeoutError) : h.onAbort?.(info));
    };
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    ac.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await Promise.race([this.provider.chat({
        messages, signal: ac.signal, memoryContext: memoryContext || undefined,
        onPhase: (phase) => { if (current()) budget.setPhase(phase); },
        onProgress: () => { if (current()) budget.progress(); },
        onToken: (t) => { if (current()) { budget.progress(); h.onToken(t); } },
        onThinking: (t) => { if (current()) { budget.progress(); h.onThinking?.(t); } },
        onData: (data) => {
          if (current()) { budget.progress(); if (data && Object.keys(data).length) h.onData(data); }
        },
      }), aborted]);
      // Each callback can re-enter (e.g. start a new turn). Recheck ownership
      // after every boundary so old usage/data/terminal events cannot leak.
      if (current() && result.usage) h.onUsage?.(result.usage);
      if (current() && result.data && Object.keys(result.data).length) h.onData(result.data);
      if (current()) h.onMcpCalls?.(result.mcpCalls);
      settle(() => h.onDone(result.text));
    } catch (e) {
      settle(() => h.onError(e instanceof Error ? e : new Error(String(e))));
    } finally {
      cleanup();
    }
  }

  /** Plain completion (history compaction — net/compact.ts): no tools, no
   *  reply shaping, no streaming. One-shot; cancellation is via the signal
   *  the caller passes in. */
  async complete(messages: ChatMessage[], signal: AbortSignal): Promise<string> {
    console.log("[llm] ── complete ──");
    return this.provider.complete(messages, signal);
  }
}
