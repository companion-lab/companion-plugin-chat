import { afterEach, describe, expect, it, vi } from "vitest";

const createProvider = vi.hoisted(() => vi.fn());
vi.mock("./providers", () => ({ createProvider }));
import { RouterClient } from "./ws";
import { DEFAULT_TURN_DEADLINE_POLICY } from "./deadlines";

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("tool budgets", () => {
  it("reports deadline exhaustion even when the provider never settles", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    createProvider.mockReturnValue({
      kind: "openai",
      chat: vi.fn((request) => {
        signal = request.signal;
        return new Promise(() => {});
      }),
    });
    const onError = vi.fn();
    const onAbort = vi.fn();
    const onDone = vi.fn();
    const client = new RouterClient("openai", "http://localhost", "", "test");
    const running = client.chat([], { onToken: vi.fn(), onData: vi.fn(), onError, onAbort, onDone });
    await vi.advanceTimersByTimeAsync(DEFAULT_TURN_DEADLINE_POLICY.firstProgressMs);
    await running;
    expect(signal?.aborted).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0].message).toContain("time budget exhausted");
    expect(onAbort).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(client.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps operator cancellation separate from exhaustion", async () => {
    vi.useFakeTimers();
    createProvider.mockReturnValue({ kind: "openai", chat: () => new Promise(() => {}) });
    const onError = vi.fn();
    const onAbort = vi.fn();
    const client = new RouterClient("openai", "http://localhost", "", "test");
    const running = client.chat([], { onToken: vi.fn(), onData: vi.fn(), onDone: vi.fn(), onError, onAbort });
    client.cancel();
    await running;
    expect(onAbort).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
