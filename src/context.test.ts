import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWire,
  estimateContextTokens,
  isTagOnlyAssistant,
  speakableText,
} from "./context";
import type { Msg } from "./chat-history";

const att = (name: string, dataBase64?: string) => ({
  name,
  mime: "image/png",
  size: dataBase64?.length ?? 0,
  ...(dataBase64 ? { dataBase64 } : {}),
});

// ─── Expression-only turn handling ───

describe("speakableText", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("strips bare angle-bracket tags", () => {
    expect(speakableText("<<happy1>>")).toBe("");
    expect(speakableText("<<happy1>><<neutral1>>")).toBe("");
    // The spaced prefixed form small models emit.
    expect(speakableText("<<emotion: happy1>>\n\nWhy did the scarecrow win?")).toBe(
      "Why did the scarecrow win?",
    );
  });

  it("strips bracketed variants only for names the reply owner knows", () => {
    vi.stubGlobal("__companion_host__", {
      reply: {
        get: () => ({
          schema: {
            properties: {
              emotion: { enum: ["happy1", "neutral1"] },
              motion: { enum: ["none"] },
            },
          },
        }),
      },
    });
    expect(speakableText("【happy1】")).toBe("");
    expect(speakableText("[happy1] (neutral1)")).toBe("");
    // Ordinary parenthesized prose survives — "mostly" is not a tag name.
    expect(speakableText("I am fine (mostly)")).toBe("I am fine (mostly)");
  });

  it("keeps real text intact", () => {
    expect(speakableText("Here is your joke: outstanding!")).toBe(
      "Here is your joke: outstanding!",
    );
  });
});

describe("isTagOnlyAssistant", () => {
  it("matches assistant turns that are nothing but tags", () => {
    expect(isTagOnlyAssistant({ role: "assistant", text: "<<happy1>>" })).toBe(true);
    expect(isTagOnlyAssistant({ role: "assistant", text: "<<playful1>><<happy1>>" })).toBe(true);
    // User messages and text-bearing turns are never tag-only.
    expect(isTagOnlyAssistant({ role: "user", text: "<<happy1>>" })).toBe(false);
    expect(
      isTagOnlyAssistant({ role: "assistant", text: "<<happy1>> here is a joke" }),
    ).toBe(false);
  });
});

describe("buildWire expression-only filtering", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("drops tag-only assistant turns and merges the neighboring user messages", () => {
    const history: Msg[] = [
      { role: "user", text: "Hello" },
      { role: "assistant", text: "<<happy1>>" },
      { role: "user", text: "Meh." },
      { role: "assistant", text: "<<neutral1>>" },
      { role: "user", text: "tell me a joke" },
    ];
    expect(buildWire(history)).toEqual([
      { role: "user", content: "Hello\nMeh.\ntell me a joke" },
    ]);
  });

  it("keeps assistant turns that carry real text alongside tags", () => {
    const history: Msg[] = [
      { role: "user", text: "tell me a joke" },
      { role: "assistant", text: "<<emotion: happy1>>\n\nWhy did the scarecrow win?" },
      { role: "user", text: "another one" },
    ];
    expect(buildWire(history)).toEqual([
      { role: "user", content: "tell me a joke" },
      { role: "assistant", content: "<<emotion: happy1>>\n\nWhy did the scarecrow win?" },
      { role: "user", content: "another one" },
    ]);
  });
});

describe("buildWire", () => {
  it("maps plain messages to string content", () => {
    const history: Msg[] = [
      { role: "user", text: "hi" },
      { role: "assistant", text: "yo" },
    ];
    expect(buildWire(history)).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
    ]);
  });

  it("passes live attachments in the protocol field, string content intact", () => {
    const history: Msg[] = [
      { role: "user", text: "look at this", attachments: [att("a.png", "AAA")] },
    ];
    expect(buildWire(history)).toEqual([
      {
        role: "user",
        content: "look at this",
        attachments: [{ name: "a.png", mime: "image/png", base64: "AAA" }],
      },
    ]);
  });

  it("degrades data-less attachments to an inline note", () => {
    const history: Msg[] = [
      {
        role: "user",
        text: "look at this",
        attachments: [att("old.png"), att("live.png", "BBB")],
      },
    ];
    expect(buildWire(history)).toEqual([
      {
        role: "user",
        content: "look at this\n[attached file: old.png (image/png)]",
        attachments: [{ name: "live.png", mime: "image/png", base64: "BBB" }],
      },
    ]);
  });

  it("passes video frames through as a bytes-less live attachment", () => {
    const history: Msg[] = [
      {
        role: "user",
        text: "watch",
        attachments: [
          { name: "clip.mp4", mime: "video/mp4", size: 0, frames: [{ dataBase64: "F0", atMs: 0 }] },
          att("gone.png"),
        ],
      },
    ];
    expect(buildWire(history)).toEqual([
      {
        role: "user",
        content: "watch\n[attached file: gone.png (image/png)]",
        attachments: [
          {
            name: "clip.mp4",
            mime: "video/mp4",
            base64: "",
            frames: [{ dataBase64: "F0", atMs: 0 }],
          },
        ],
      },
    ]);
  });

  it("emits only the note when no attachment has bytes", () => {
    const history: Msg[] = [
      { role: "user", text: "", attachments: [att("old.png")] },
    ];
    expect(buildWire(history)).toEqual([
      { role: "user", content: "[attached file: old.png (image/png)]" },
    ]);
  });

  it("never attaches anything to non-user messages", () => {
    const history: Msg[] = [
      { role: "system", text: "summary", kind: "compact" },
      { role: "assistant", text: "ok", attachments: [att("x.png", "X")] },
    ];
    expect(buildWire(history)).toEqual([
      { role: "user", content: "[Earlier conversation summary]\nsummary" },
      { role: "assistant", content: "ok" },
    ]);
  });
});

describe("buildWire reasoning passthrough", () => {
  it("carries assistant reasoning onto the wire message", () => {
    const history: Msg[] = [
      { role: "user", text: "hi" },
      { role: "assistant", text: "yo", reasoning: "thought hard" },
    ];
    expect(buildWire(history)).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo", reasoning: "thought hard" },
    ]);
  });

  it("never attaches reasoning to non-assistant messages", () => {
    const history: Msg[] = [{ role: "user", text: "hi", reasoning: "nope" }];
    expect(buildWire(history)).toEqual([{ role: "user", content: "hi" }]);
  });

  it("concatenates reasonings when same-role neighbors merge", () => {
    const history: Msg[] = [
      { role: "assistant", text: "one", reasoning: "a" },
      { role: "assistant", text: "two", reasoning: "b" },
    ];
    expect(buildWire(history)).toEqual([
      { role: "assistant", content: "one\ntwo", reasoning: "a\n\nb" },
    ]);
  });

  it("merges a reasoning-less neighbor without inventing the field", () => {
    const history: Msg[] = [
      { role: "assistant", text: "one", reasoning: "a" },
      { role: "assistant", text: "two" },
    ];
    expect(buildWire(history)).toEqual([
      { role: "assistant", content: "one\ntwo", reasoning: "a" },
    ]);
  });
});

describe("estimateContextTokens", () => {
  it("counts attachments at flat per-kind figures, not base64 length", () => {
    const wire = buildWire([
      { role: "user", text: "look", attachments: [att("a.png", "A".repeat(1_000_000))] },
    ]);
    // A million base64 chars would be 250k tokens via chars/4; an image
    // counts as its flat 1100 instead.
    expect(estimateContextTokens(wire, "sys")).toBeLessThan(2000);
    expect(estimateContextTokens(wire, "sys")).toBeGreaterThanOrEqual(1100);
  });

  it("counts data-less notes as plain text", () => {
    const wire = buildWire([
      { role: "user", text: "", attachments: [att("old.png")] },
    ]);
    // "[attached file: old.png (image/png)]" = 36 chars → 9 tokens.
    expect(estimateContextTokens(wire, "")).toBe(9);
  });

  it("counts replayed reasoning as input text", () => {
    const wire = buildWire([
      { role: "assistant", text: "yo", reasoning: "x".repeat(40) },
    ]);
    // "yo" → 1 token, 40 chars of reasoning → 10.
    expect(estimateContextTokens(wire, "")).toBe(11);
  });
});
