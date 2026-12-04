import { describe, expect, it } from "vitest";
import { padMissingReasoning } from "./reasoning";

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
