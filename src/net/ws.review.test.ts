import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const provider = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("./providers", () => ({
  createProvider: () => ({ kind: "openai", chat: provider.chat }),
}));
import { RouterClient, type ClientEvents } from "./ws";
import type { ProviderRequest, ProviderResult } from "./types";
const reply: ProviderResult = {
  text: "<think>private-reasoning</think>Reply",
  reasoning: "separate-reasoning",
  data: { mood: "ok" },
  mcpCalls: ["fixture__read"],
  usage: { inputTokens: 12, outputTokens: 3 },
};
const handlers = () => ({
  onToken: vi.fn(),
  onThinking: vi.fn(),
  onUsage: vi.fn(),
  onData: vi.fn(),
  onMcpCalls: vi.fn(),
  onDone: vi.fn(),
  onError: vi.fn(),
  onAbort: vi.fn(),
});
let requests: ProviderRequest[], resolves: Array<(r: ProviderResult) => void>;
const client = () =>
  new RouterClient("openai", "", "", "", undefined, undefined, {
    firstProgressMs: 100,
  });
beforeEach(() => {
  vi.useFakeTimers();
  requests = [];
  resolves = [];
  provider.chat.mockReset().mockImplementation((r: ProviderRequest) => {
    requests.push(r);
    return new Promise<ProviderResult>((resolve) => resolves.push(resolve));
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function noResult(h: ReturnType<typeof handlers>) {
  expect(h.onDone).not.toHaveBeenCalled();
  expect(h.onUsage).not.toHaveBeenCalled();
  expect(h.onMcpCalls).not.toHaveBeenCalled();
}
function noSuccessLog() {
  expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain(
    "── response ──",
  );
}

describe("integrated reasoning ownership", () => {
  it.each([false, true])(
    "thinking re-entry between reasoning and speech in one delta, replace=%s",
    async (replace) => {
      const c = client(),
        old = handlers(),
        next = handlers();
      let newer: Promise<void> | undefined;
      old.onThinking.mockImplementation(() => {
        if (replace) newer = c.chat([], next);
        else c.cancel();
      });
      const turn = c.chat([], old);
      requests[0].onToken?.("<think>Thought</think>Old speech");
      resolves[0](reply);
      await turn;
      expect(old.onThinking).toHaveBeenCalledWith("Thought");
      expect(old.onToken).not.toHaveBeenCalled();
      noResult(old);
      noSuccessLog();
      requests[0].onThinking?.("late");
      requests[0].onToken?.("late");
      expect(old.onThinking).toHaveBeenCalledOnce();
      if (replace) {
        expect(c.active).toBe(true);
        c.cancel();
        await newer;
      }
    },
  );
  it.each(["<thi", "<think>Held</thi"])(
    "cancel does not flush a partial inline tag: %s",
    async (partial) => {
      const c = client(),
        h = handlers();
      const turn = c.chat([], h);
      requests[0].onToken?.(partial);
      const before = [
        h.onThinking.mock.calls.length,
        h.onToken.mock.calls.length,
      ];
      c.cancel();
      resolves[0](reply);
      await turn;
      requests[0].onToken?.("nk>late");
      requests[0].onThinking?.("late");
      expect([
        h.onThinking.mock.calls.length,
        h.onToken.mock.calls.length,
      ]).toEqual(before);
      noResult(h);
      noSuccessLog();
    },
  );
  it.each([
    "token",
    "thinking",
    "flush-token",
    "flush-thinking",
    "usage",
    "data",
    "tools",
  ] as const)(
    "new turn inside %s prevents remaining old events",
    async (stage) => {
      const c = client(),
        old = handlers(),
        next = handlers();
      let newer: Promise<void> | undefined;
      const reenter = () => {
        newer = c.chat([], next);
      };
      const field = (
        {
          token: "onToken",
          thinking: "onThinking",
          "flush-token": "onToken",
          "flush-thinking": "onThinking",
          usage: "onUsage",
          data: "onData",
          tools: "onMcpCalls",
        } as const
      )[stage];
      old[field].mockImplementation(reenter);
      const turn = c.chat([], old);
      if (stage === "token") requests[0].onToken?.("old");
      if (stage === "thinking") requests[0].onThinking?.("old-thought");
      if (stage === "flush-token") requests[0].onToken?.("<");
      if (stage === "flush-thinking") requests[0].onToken?.("<think><");
      resolves[0](reply);
      await turn;
      expect(old[field]).toHaveBeenCalledOnce();
      expect(old.onDone).not.toHaveBeenCalled();
      noSuccessLog();
      if (!["data", "tools"].includes(stage))
        expect(old.onData).not.toHaveBeenCalled();
      if (stage !== "tools") expect(old.onMcpCalls).not.toHaveBeenCalled();
      if (!["usage", "data", "tools"].includes(stage))
        expect(old.onUsage).not.toHaveBeenCalled();
      expect(c.active).toBe(true);
      requests[0].onData?.({ stale: true });
      requests[0].onThinking?.("stale");
      expect(next.onData).not.toHaveBeenCalled();
      expect(next.onThinking).not.toHaveBeenCalled();
      c.cancel();
      await newer;
    },
  );
});

describe("synchronous terminal notification boundary", () => {
  it.each(["abort", "timeout", "error", "done"])(
    "contains throwing %s callback after cleanup and permits re-entry",
    async (terminal) => {
      const c = client(),
        old = handlers(),
        next = handlers();
      let newer: Promise<void> | undefined;
      const field =
        terminal === "abort"
          ? "onAbort"
          : terminal === "done"
            ? "onDone"
            : "onError";
      old[field].mockImplementation(() => {
        expect(c.active).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        newer = c.chat([], next);
        throw new Error("must-not-be-logged-private-payload");
      });
      if (terminal === "error")
        provider.chat.mockImplementationOnce((r: ProviderRequest) => {
          requests.push(r);
          return Promise.reject(new Error("synthetic provider failure"));
        });
      const turn = c.chat([], old);
      const removed = vi.spyOn(requests[0].signal, "removeEventListener");
      if (terminal === "abort") expect(() => c.cancel()).not.toThrow();
      if (terminal === "timeout") await vi.advanceTimersByTimeAsync(100);
      if (terminal === "done") resolves[0](reply);
      await turn;
      expect(old[field]).toHaveBeenCalledOnce();
      expect(
        old.onDone.mock.calls.length +
          old.onError.mock.calls.length +
          old.onAbort.mock.calls.length,
      ).toBe(1);
      expect(
        removed.mock.calls.filter(([name]) => name === "abort"),
      ).toHaveLength(1);
      expect(console.warn).toHaveBeenCalledWith(
        `[llm] terminal callback failed (${field})`,
      );
      expect(
        vi.mocked(console.warn).mock.calls.flat().join("\n"),
      ).not.toContain("private-payload");
      expect(c.active).toBe(true);
      c.cancel();
      await newer;
      expect(next.onAbort).toHaveBeenCalledOnce();
    },
  );
  it("newest turn wins when predecessor starts newer then throws; intermediate has no handlers", async () => {
    const c = client(),
      old = handlers(),
      middle = handlers(),
      newest = handlers();
    let nested: Promise<void> | undefined;
    old.onAbort.mockImplementation(() => {
      nested = c.chat([], newest);
      throw new Error("synthetic");
    });
    const first = c.chat([], old);
    const intermediate = c.chat([], middle);
    await first;
    await intermediate;
    expect(provider.chat).toHaveBeenCalledTimes(2);
    for (const fn of Object.values(middle)) expect(fn).not.toHaveBeenCalled();
    expect(c.active).toBe(true);
    c.cancel();
    await nested;
    expect(newest.onAbort).toHaveBeenCalledOnce();
  });
});

describe("upstream log observability", () => {
  it("retains labels and fields on success without newly logging reasoning metadata", async () => {
    const c = client(),
      h = handlers();
    const turn = c.chat(
      [
        {
          role: "assistant",
          content: "prior reply",
          reasoning: "history-secret",
        },
        { role: "user", content: "Synthetic question" },
      ],
      h,
    );
    resolves[0](reply);
    await turn;
    const output = vi.mocked(console.log).mock.calls.flat().join("\n");
    for (const expected of [
      "[llm] ── request ──",
      "[llm] provider: openai",
      '[llm]   user: "Synthetic question"',
      "[llm] ── response ──",
      '[llm] text:    "Reply"',
      '[llm] data:    {"mood":"ok"}',
      "[llm] mcp:     fixture__read",
      "[llm] usage:   12 in / 3 out",
    ])
      expect(output).toContain(expected);
    for (const hidden of [
      "history-secret",
      "private-reasoning",
      "separate-reasoning",
    ])
      expect(output).not.toContain(hidden);
    expect(h.onDone).toHaveBeenCalledWith("Reply", "separate-reasoning");
  });
  it.each(["aborted", "replaced", "failed"])(
    "no success record for %s turn",
    async (state) => {
      const c = client(),
        h = handlers();
      let next: Promise<void> | undefined;
      if (state === "failed")
        provider.chat.mockRejectedValueOnce(new Error("synthetic failure"));
      const turn = c.chat([{ role: "user", content: "synthetic" }], h);
      if (state === "aborted") c.cancel();
      if (state === "replaced") next = c.chat([], handlers());
      if (state !== "failed") resolves[0](reply);
      await turn;
      noSuccessLog();
      if (next) {
        c.cancel();
        await next;
      }
    },
  );
});
