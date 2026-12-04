import { describe, expect, it } from "vitest";
import {
  InlineReasoningSplitter,
  padMissingReasoning,
  stripInlineReasoning,
  type ReasoningSplit,
} from "./reasoning";

describe("padMissingReasoning", () => {
  it("pads assistant messages that lack reasoning_content", () => {
    const convo = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
      { role: "user", content: "again" },
    ];
    expect(padMissingReasoning(convo)).toBe(1);
    expect(convo[2]).toEqual({
      role: "assistant",
      content: "yo",
      reasoning_content: "",
    });
    // Untouched: everything that isn't a reasoning-less assistant message.
    expect(convo[0]).not.toHaveProperty("reasoning_content");
    expect(convo[1]).not.toHaveProperty("reasoning_content");
    expect(convo[3]).not.toHaveProperty("reasoning_content");
  });

  it("leaves existing reasoning_content values alone", () => {
    const convo = [
      { role: "assistant", content: "a", reasoning_content: "thought" },
      { role: "assistant", content: "b", reasoning_content: "" },
    ];
    expect(padMissingReasoning(convo)).toBe(0);
    expect(convo[0].reasoning_content).toBe("thought");
    expect(convo[1].reasoning_content).toBe("");
  });

  it("reports 0 once every assistant message carries the field", () => {
    const convo = [{ role: "assistant", content: "a" }];
    expect(padMissingReasoning(convo)).toBe(1);
    expect(padMissingReasoning(convo)).toBe(0);
  });

  it("never touches tool messages or malformed entries", () => {
    const convo = [
      { role: "tool", tool_call_id: "t1", content: "result" },
      null,
      { role: "assistant" },
    ];
    expect(padMissingReasoning(convo)).toBe(1);
    expect(convo[0]).not.toHaveProperty("reasoning_content");
    expect(convo[2]).toEqual({ role: "assistant", reasoning_content: "" });
  });
});

// Feeds each argument to a fresh splitter as its own delta and returns what
// came out per channel: the chunks in call order, then their concatenation.
function split(...deltas: string[]) {
  const splitter = new InlineReasoningSplitter();
  const text: string[] = [];
  const reasoning: string[] = [];
  const take = (out: ReasoningSplit) => {
    if (out.text) text.push(out.text);
    if (out.reasoning) reasoning.push(out.reasoning);
  };
  for (const d of deltas) take(splitter.push(d));
  take(splitter.flush());
  return { text: text.join(""), reasoning: reasoning.join(""), textChunks: text, reasoningChunks: reasoning };
}

describe("InlineReasoningSplitter", () => {
  it("passes a reply without tags through untouched, chunk for chunk", () => {
    // Byte-identical to an unfiltered stream: a provider that already keeps
    // reasoning off onToken must not notice the splitter is there.
    expect(split("Hel", "lo ", "the", "re!")).toEqual({
      text: "Hello there!",
      reasoning: "",
      textChunks: ["Hel", "lo ", "the", "re!"],
      reasoningChunks: [],
    });
  });

  it("sends a leading think block to reasoning and lets only the reply through", () => {
    expect(split("<think>", "The user said hi.", "</think>", "\n\n", "Hi!")).toEqual({
      text: "Hi!",
      reasoning: "The user said hi.",
      textChunks: ["Hi!"],
      reasoningChunks: ["The user said hi."],
    });
  });

  it("resolves a tag that arrives split across deltas", () => {
    expect(split("<th", "ink>pondering</th", "ink>", "Answer")).toEqual({
      text: "Answer",
      reasoning: "pondering",
      textChunks: ["Answer"],
      reasoningChunks: ["pondering"],
    });
  });

  it("never emits a half tag while it could still complete", () => {
    // "<t" after "2 " is held, not spoken: it may be the start of "<think>".
    const splitter = new InlineReasoningSplitter();
    expect(splitter.push("2 <")).toEqual({ text: "2 ", reasoning: "" });
    expect(splitter.push("t")).toEqual({ text: "", reasoning: "" });
    expect(splitter.push(" 4")).toEqual({ text: "<t 4", reasoning: "" });
  });

  it("streams reasoning as it arrives instead of waiting for the closer", () => {
    const splitter = new InlineReasoningSplitter();
    expect(splitter.push("<think>step one...")).toEqual({ text: "", reasoning: "step one..." });
    expect(splitter.push(" step two")).toEqual({ text: "", reasoning: " step two" });
  });

  it("keeps an unterminated block unspoken to the end", () => {
    expect(split("<think>ran out of", " tokens")).toEqual({
      text: "",
      reasoning: "ran out of tokens",
      textChunks: [],
      reasoningChunks: ["ran out of", " tokens"],
    });
  });

  it("accepts the <thinking> spelling in any case", () => {
    expect(split("<THINKING>", "hmm", "</Thinking>", "ok")).toEqual({
      text: "ok",
      reasoning: "hmm",
      textChunks: ["ok"],
      reasoningChunks: ["hmm"],
    });
  });

  it("drops a stray closing tag instead of speaking it", () => {
    // A chat template that opens <think> in the prompt leaves only the
    // closer in the model's output.
    expect(split("Sure!", "</think>", " Here you go.")).toEqual({
      text: "Sure! Here you go.",
      reasoning: "",
      textChunks: ["Sure!", " Here you go."],
      reasoningChunks: [],
    });
  });

  it("cuts a block out of the middle of a reply without touching the rest", () => {
    expect(split("Part one ", "<think>double-check</think>", " part two")).toEqual({
      text: "Part one  part two",
      reasoning: "double-check",
      textChunks: ["Part one ", " part two"],
      reasoningChunks: ["double-check"],
    });
  });

  it("releases a held partial tag as text when the stream ends", () => {
    expect(split("Is 5 <", " 4? Yes. And 3 <")).toEqual({
      text: "Is 5 < 4? Yes. And 3 <",
      reasoning: "",
      textChunks: ["Is 5 ", "< 4? Yes. And 3 ", "<"],
      reasoningChunks: [],
    });
  });

  it("carries across the steps of a tool loop", () => {
    // A thinking model reasons again before each step's reply.
    expect(
      split("<think>need a tool</think>\n\n", "<think>got the result</think>\n\nAll set."),
    ).toEqual({
      text: "All set.",
      reasoning: "need a toolgot the result",
      textChunks: ["All set."],
      reasoningChunks: ["need a tool", "got the result"],
    });
  });
});

describe("stripInlineReasoning", () => {
  it("removes the reasoning and the blank line that trails a leading block", () => {
    expect(stripInlineReasoning("<think>hmm</think>\n\nHi!")).toBe("Hi!");
  });

  it("leaves replies without tags alone", () => {
    expect(stripInlineReasoning("Hi!\n\nBye.")).toBe("Hi!\n\nBye.");
    expect(stripInlineReasoning("")).toBe("");
  });

  it("cuts a trailing block that never closed", () => {
    expect(stripInlineReasoning("Sure!<think>and then")).toBe("Sure!");
  });
});
