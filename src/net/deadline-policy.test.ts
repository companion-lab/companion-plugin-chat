import { afterEach, beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("./providers", () => ({
  createProvider: () => ({ kind: "openai", chat: m.chat }),
}));
import { RouterClient } from "./ws";
const events = () => ({
  onToken: vi.fn(),
  onData: vi.fn(),
  onDone: vi.fn(),
  onError: vi.fn(),
  onAbort: vi.fn(),
  onUsage: vi.fn(),
  onMcpCalls: vi.fn(),
});
const result = {
  text: "done",
  data: {},
  mcpCalls: [],
  usage: { inputTokens: 1, outputTokens: 1 },
};
beforeEach(() => {
  vi.useFakeTimers();
  m.chat.mockReset();
});
afterEach(() => vi.useRealTimers());
it("permits slow local prefill past the old wall deadline", async () => {
  let resolve: any;
  m.chat.mockImplementation(() => new Promise((r) => (resolve = r)));
  const c = new RouterClient("openai", "", "", "");
  const h = events();
  const run = c.chat([], h);
  await vi.advanceTimersByTimeAsync(150_000);
  expect(c.active).toBe(true);
  expect(h.onError).not.toHaveBeenCalled();
  resolve(result);
  await run;
  expect(h.onDone).toHaveBeenCalledWith("done", undefined);
  expect(vi.getTimerCount()).toBe(0);
});
it("permits a healthy long stream while bounding inactivity", async () => {
  let req: any, resolve: any;
  m.chat.mockImplementation((r) => {
    req = r;
    return new Promise((s) => (resolve = s));
  });
  const c = new RouterClient("openai", "", "", "");
  const h = events();
  const run = c.chat([], h);
  for (let i = 0; i < 8; i++) {
    await vi.advanceTimersByTimeAsync(45_000);
    req.onToken("x");
    expect(h.onError).not.toHaveBeenCalled();
  }
  resolve(result);
  await run;
  expect(h.onDone).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it("detects a stalled stream after progress", async () => {
  let req: any;
  m.chat.mockImplementation((r) => {
    req = r;
    return new Promise(() => {});
  });
  const c = new RouterClient("openai", "", "", "");
  const h = events();
  const run = c.chat([], h);
  req.onToken("x");
  await vi.advanceTimersByTimeAsync(60_001);
  await run;
  expect(h.onError.mock.calls[0][0].message).toContain("stalled");
  expect(vi.getTimerCount()).toBe(0);
});
it("pauses active computation budget during permitted human wait", async () => {
  let req: any, resolve: any;
  m.chat.mockImplementation((r) => {
    req = r;
    return new Promise((s) => (resolve = s));
  });
  const c = new RouterClient("openai", "", "", "");
  const h = events();
  const run = c.chat([], h);
  req.onPhase?.("human");
  await vi.advanceTimersByTimeAsync(240_000);
  expect(c.active).toBe(true);
  req.onPhase?.("model");
  await vi.advanceTimersByTimeAsync(150_000);
  expect(h.onError).not.toHaveBeenCalled();
  resolve(result);
  await run;
  expect(h.onDone).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it("retains a finite active safety limit despite continuous progress", async () => {
  let req: any;
  m.chat.mockImplementation((r) => {
    req = r;
    return new Promise(() => {});
  });
  const c = new RouterClient("openai", "", "", "");
  const h = events();
  const run = c.chat([], h);
  for (let i = 0; i < 14 && c.active; i++) {
    await vi.advanceTimersByTimeAsync(45_000);
    req.onToken("x");
  }
  await run;
  expect(h.onError.mock.calls[0][0].message).toContain("active");
  expect(vi.getTimerCount()).toBe(0);
});
it("distinguishes operator cancel and exposes non-cancellable backend work", async () => {
  let req: any;
  m.chat.mockImplementation((r) => {
    req = r;
    return new Promise(() => {});
  });
  const c = new RouterClient("openai", "", "", "");
  const h = events();
  const run = c.chat([], h);
  req.onPhase?.("tool");
  c.cancel();
  await run;
  expect(h.onAbort).toHaveBeenCalledWith({ backendMayContinue: true });
  expect(h.onError).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it("does not deliver old terminal usage or result into a newer turn", async () => {
  let oldResolve: any;
  m.chat
    .mockImplementationOnce(() => new Promise((r) => (oldResolve = r)))
    .mockImplementationOnce(() => new Promise(() => {}));
  const c = new RouterClient("openai", "", "", "");
  const old = events(),
    next = events();
  const a = c.chat([], old),
    b = c.chat([], next);
  oldResolve(result);
  await a;
  expect(old.onDone).not.toHaveBeenCalled();
  expect(old.onUsage).not.toHaveBeenCalled();
  expect(c.active).toBe(true);
  c.cancel();
  await b;
  expect(vi.getTimerCount()).toBe(0);
});

it("honors finite caller policy overrides", async () => {
  m.chat.mockImplementation(() => new Promise(() => {}));
  const c = new RouterClient("openai", "", "", "", undefined, undefined, {
    firstProgressMs: 500,
    activeTurnMs: 5000,
  });
  const h = events();
  const run = c.chat([], h);
  await vi.advanceTimersByTimeAsync(499);
  expect(c.active).toBe(true);
  await vi.advanceTimersByTimeAsync(2);
  await run;
  expect(h.onError.mock.calls[0][0].message).toContain("first progress");
  expect(vi.getTimerCount()).toBe(0);
});
it("cannot prolong human safety by repeating phase notifications", async () => {
  let req: any;
  m.chat.mockImplementation((r) => {
    req = r;
    return new Promise(() => {});
  });
  const c = new RouterClient("openai", "", "", "");
  const h = events();
  const run = c.chat([], h);
  req.onPhase("human");
  await vi.advanceTimersByTimeAsync(200_000);
  req.onPhase("human");
  await vi.advanceTimersByTimeAsync(130_001);
  await run;
  expect(h.onError.mock.calls[0][0].message).toContain("human wait");
  expect(vi.getTimerCount()).toBe(0);
});
it("accumulates human wait across separate questions", async () => {
  let req: any;
  m.chat.mockImplementation((r) => {
    req = r;
    return new Promise(() => {});
  });
  const c = new RouterClient("openai", "", "", "");
  const h = events();
  const run = c.chat([], h);
  req.onPhase("human");
  await vi.advanceTimersByTimeAsync(200_000);
  req.onPhase("model");
  await vi.advanceTimersByTimeAsync(10_000);
  req.onPhase("human");
  await vi.advanceTimersByTimeAsync(130_001);
  await run;
  expect(h.onError.mock.calls[0][0].message).toContain("human wait");
  expect(vi.getTimerCount()).toBe(0);
});
it("reports a bounded tool wait without claiming underlying cancellation", async () => {
  let req: any;
  m.chat.mockImplementation((r) => {
    req = r;
    return new Promise(() => {});
  });
  const c = new RouterClient("openai", "", "", "");
  const h = events();
  const run = c.chat([], h);
  req.onPhase("tool");
  await vi.advanceTimersByTimeAsync(300_001);
  await run;
  expect(h.onError.mock.calls[0][0].message).toContain(
    "backend work may continue",
  );
  expect(h.onAbort).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it("rechecks identity after a usage callback starts a new turn", async () => {
  m.chat
    .mockResolvedValueOnce({ ...result, data: { emotion: "old" } })
    .mockImplementationOnce(() => new Promise(() => {}));
  const c = new RouterClient("openai", "", "", "");
  const old = events(),
    next = events();
  let b: Promise<void> | undefined;
  old.onUsage.mockImplementation(() => {
    b = c.chat([], next);
  });
  await c.chat([], old);
  expect(old.onUsage).toHaveBeenCalledOnce();
  expect(old.onData).not.toHaveBeenCalled();
  expect(old.onMcpCalls).not.toHaveBeenCalled();
  expect(old.onDone).not.toHaveBeenCalled();
  expect(c.active).toBe(true);
  c.cancel();
  await b;
  expect(vi.getTimerCount()).toBe(0);
});
it.each([0, -1, Infinity, NaN, 0.5, 2_147_483_648])(
  "rejects unsafe deadline override %s",
  async (value) => {
    const { deadlinePolicy } = await import("./deadlines");
    expect(() => deadlinePolicy({ firstProgressMs: value })).toThrow(
      "Invalid turn deadline",
    );
  },
);
const malformedPolicies: Array<{ value: unknown; name: string }> = [
  null,
  [],
  "disabled",
  { unexpected: 100 },
  { constructor: 100 },
].map((value) => ({ value, name: JSON.stringify(value) }));
it.each(malformedPolicies)(
  "rejects malformed or unknown deadline policy $name",
  async ({ value }) => {
    const { deadlinePolicy } = await import("./deadlines");
    expect(() => deadlinePolicy(value as any)).toThrow();
  },
);
