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

  it("keeps a configured model, voice and key", () => {
    expect(
      normalizeLiveApi({
        url: "https://example.test",
        key: "k",
        model: "gemini-live-x",
        voice: "Puck",
      }),
    ).toEqual({
      url: "https://example.test",
      key: "k",
      model: "gemini-live-x",
      voice: "Puck",
    });
  });
});
