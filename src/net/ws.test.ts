import { afterEach, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("./providers", () => ({
  createProvider: () => ({ kind: "openai", chat: mock.chat }),
}));
import { RouterClient } from "./ws";
import { DEFAULT_TURN_DEADLINE_POLICY } from "./deadlines";
const handlers = () => ({
  onToken: vi.fn(),
  onData: vi.fn(),
  onDone: vi.fn(),
  onError: vi.fn(),
  onAbort: vi.fn(),
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});
it("settles a deadline even when provider ignores abort and suppresses late deltas", async () => {
  vi.useFakeTimers();
  let request: any;
  mock.chat.mockImplementation((r) => {
    request = r;
    return new Promise(() => {});
  });
  const client = new RouterClient("openai", "", "", "");
  const h = handlers();
  const turn = client.chat([], h);
  await vi.advanceTimersByTimeAsync(
    DEFAULT_TURN_DEADLINE_POLICY.firstProgressMs,
  );
  await turn;
  request.onToken("late");
  request.onData({ stale: true });
  expect(h.onError).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining("Turn time budget exhausted"),
    }),
  );
  expect(h.onAbort).not.toHaveBeenCalled();
  expect(h.onToken).not.toHaveBeenCalled();
  expect(h.onData).not.toHaveBeenCalled();
  expect(client.active).toBe(false);
});
it("old cancellation cannot clear the new active turn", async () => {
  const requests: any[] = [];
  mock.chat.mockImplementation((r) => {
    requests.push(r);
    return new Promise(() => {});
  });
  const client = new RouterClient("openai", "", "", "");
  const old = handlers(),
    next = handlers();
  const a = client.chat([], old);
  client.cancel();
  const b = client.chat([], next);
  await a;
  expect(client.active).toBe(true);
  requests[0].onToken("old");
  expect(old.onToken).not.toHaveBeenCalled();
  expect(next.onToken).not.toHaveBeenCalled();
  client.cancel();
  await b;
  expect(old.onAbort).toHaveBeenCalledTimes(1);
  expect(next.onAbort).toHaveBeenCalledTimes(1);
});
it("reentrant onAbort cannot orphan the newer request", async () => {
  vi.useFakeTimers();
  mock.chat.mockReset().mockImplementation(() => new Promise(() => {}));
  const c = new RouterClient("openai", "", "", "");
  const old = handlers(),
    inner = handlers(),
    outer = handlers();
  let nested: Promise<void> | undefined;
  old.onAbort.mockImplementation(() => {
    nested = c.chat([], inner);
  });
  const a = c.chat([], old);
  const b = c.chat([], outer);
  await a;
  expect.soft(mock.chat).toHaveBeenCalledTimes(2);
  c.cancel();
  await vi.advanceTimersByTimeAsync(
    DEFAULT_TURN_DEADLINE_POLICY.firstProgressMs + 1,
  );
  await b;
  await nested;
  expect.soft(inner.onAbort).toHaveBeenCalledOnce();
  expect.soft(outer.onDone).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
