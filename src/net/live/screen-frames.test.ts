import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ScreenFrameStream,
  parseScreenFrame,
  type VisionCaptureMethods,
  type VisionCaptureSource,
  type VisionProvider,
} from "./screen-frames";

const envelope = (data: string, at: number) => ({
  companion_media: {
    image: { mime: "image/jpeg", data_base64: data, captured_at_ms: at },
  },
});

function makeSource(
  methods: VisionCaptureMethods,
  withChanged = true,
): { source: VisionCaptureSource; removeProvider: () => void } {
  const listeners = new Set<() => void>();
  let current: VisionProvider | null = { pluginId: "vision", methods };
  return {
    source: {
      consume: () => current,
      onChanged: withChanged
        ? (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          }
        : undefined,
    },
    removeProvider: () => {
      current = null;
      for (const listener of listeners) listener();
    },
  };
}

function makeStream(
  source: VisionCaptureSource,
  onFrame = vi.fn(),
  onError = vi.fn(),
) {
  const stream = new ScreenFrameStream(source, {
    onFrame,
    onError,
    onDebug: () => {},
  });
  return { stream, onFrame, onError };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("parseScreenFrame", () => {
  it("reads the companion_media envelope", () => {
    expect(parseScreenFrame(envelope("abc", 42))).toEqual({
      data: "abc",
      mime: "image/jpeg",
      capturedAt: 42,
    });
  });

  it("reads a bare frame object", () => {
    expect(
      parseScreenFrame({ mime: "image/png", data_base64: "xyz", captured_at_ms: 7 }),
    ).toEqual({ data: "xyz", mime: "image/png", capturedAt: 7 });
  });

  it("rejects empty and malformed frames", () => {
    expect(parseScreenFrame({ empty: true })).toBeNull();
    expect(parseScreenFrame(envelope("", 1))).toBeNull();
    expect(parseScreenFrame(null)).toBeNull();
  });
});

describe("ScreenFrameStream", () => {
  it("errors without the vision capability", async () => {
    const { stream, onFrame, onError } = makeStream({ consume: () => null });
    await stream.start();
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/Vision plugin/));
    expect(onFrame).not.toHaveBeenCalled();
    expect(stream.active).toBe(false);
  });

  it("forwards latest frames at ~1 fps and skips duplicates", async () => {
    let at = 1000;
    const latest = vi.fn(async () => ({ data_base64: "frame", captured_at_ms: at }));
    const { source } = makeSource({ screen: vi.fn(async () => envelope("prime", 0)), latest });
    const { stream, onFrame } = makeStream(source);

    await stream.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenLastCalledWith("frame", "image/jpeg");

    // Same capture timestamp: not forwarded again.
    await vi.advanceTimersByTimeAsync(1000);
    expect(onFrame).toHaveBeenCalledTimes(1);

    at = 2000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(onFrame).toHaveBeenCalledTimes(2);
    stream.stop();
  });

  it("polls at the configured fps and primes the stream with it", async () => {
    const latest = vi.fn(async () => ({ data_base64: "f", captured_at_ms: 1 }));
    const screen = vi.fn(async () => ({}));
    const { source } = makeSource({ screen, latest });
    const stream = new ScreenFrameStream(source, { fps: 5, onFrame: () => {} });

    await stream.start();
    expect(screen).toHaveBeenCalledWith({ max_width: 1280, fps: 5, points: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(latest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(199);
    expect(latest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(latest).toHaveBeenCalledTimes(2);
    stream.stop();
  });

  it("falls back to screen() when latest is absent", async () => {
    const screen = vi.fn(async (payload?: unknown) =>
      (payload as { max_width?: number } | undefined)?.max_width === 1280 &&
      screen.mock.calls.length > 1
        ? envelope("polled", 5)
        : envelope("prime", 1),
    );
    const { source } = makeSource({ screen });
    const { stream, onFrame } = makeStream(source);

    await stream.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(screen).toHaveBeenCalled();
    expect(onFrame).toHaveBeenCalledWith("polled", "image/jpeg");
    stream.stop();
  });

  it("stops polling after stop()", async () => {
    const latest = vi.fn(async () => ({ data_base64: "f", captured_at_ms: 1 }));
    const { source } = makeSource({ screen: vi.fn(async () => ({})), latest });
    const { stream, onFrame } = makeStream(source);

    await stream.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(onFrame).toHaveBeenCalledTimes(1);
    stream.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(onFrame).toHaveBeenCalledTimes(1);
  });

  it("stops when the vision provider disappears", async () => {
    const latest = vi.fn(async () => ({ data_base64: "f", captured_at_ms: 1 }));
    const { source, removeProvider } = makeSource({ screen: vi.fn(async () => ({})), latest });
    const { stream, onError } = makeStream(source);

    await stream.start();
    removeProvider();
    expect(stream.active).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/went away/));
  });

  it("surfaces a capture failure at start", async () => {
    const { source } = makeSource({
      screen: vi.fn(async () => {
        throw new Error("screen recording denied");
      }),
    });
    const { stream, onError } = makeStream(source);
    await stream.start();
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("screen recording denied"),
    );
    expect(stream.active).toBe(false);
  });
});
