import { describe, expect, it } from "vitest";
import { DEFAULT_LIVE_API_SETTINGS, normalizeLiveApi } from "./settings";

describe("normalizeLiveApi", () => {
  it("fills the defaults for an empty value", () => {
    expect(normalizeLiveApi(undefined)).toEqual(DEFAULT_LIVE_API_SETTINGS);
    expect(normalizeLiveApi(null)).toEqual(DEFAULT_LIVE_API_SETTINGS);
  });

  it("keeps an explicitly empty URL (liveWsUrl falls back to the Gemini host)", () => {
    expect(normalizeLiveApi({ url: "" }).url).toBe("");
    expect(normalizeLiveApi({ url: "http://localhost:8080" }).url).toBe(
      "http://localhost:8080",
    );
  });

  it("falls back for blank or non-string model/voice", () => {
    const n = normalizeLiveApi({ model: "   ", voice: 42 });
    expect(n.model).toBe(DEFAULT_LIVE_API_SETTINGS.model);
    expect(n.voice).toBe(DEFAULT_LIVE_API_SETTINGS.voice);
  });

  it("keeps a configured model, voice, shortcut and key", () => {
    expect(
      normalizeLiveApi({
        url: "https://example.test",
        key: "k",
        model: "gemini-live-x",
        voice: "Puck",
        liveShortcut: "Alt+L",
      }),
    ).toEqual({
      url: "https://example.test",
      key: "k",
      model: "gemini-live-x",
      voice: "Puck",
      liveShortcut: "Alt+L",
    });
  });

  it("normalizes shortcut casing/order, defaults invalid values, and preserves empty disable", () => {
    expect(normalizeLiveApi({ liveShortcut: "shift+ctrl+l" }).liveShortcut).toBe(
      "Ctrl+Shift+L",
    );
    expect(normalizeLiveApi({ liveShortcut: "" }).liveShortcut).toBe("");
    expect(normalizeLiveApi({ liveShortcut: 42 }).liveShortcut).toBe(
      DEFAULT_LIVE_API_SETTINGS.liveShortcut,
    );
  });
});
