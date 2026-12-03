import { describe, expect, it } from "vitest";
import { lastUserText } from "./loop";

describe("current turn goal", () => {
  it("uses the newest user request after a completed or interrupted turn", () => {
    expect(lastUserText([
      { role: "user", content: "Old request" },
      { role: "assistant", content: "[Response interrupted by user.]" },
      { role: "user", content: "New request" },
    ])).toBe("New request");
  });

  it("skips loop-generated tool result messages", () => {
    expect(lastUserText([
      { role: "user", content: "Old request" },
      { role: "assistant", content: "Old response" },
      { role: "user", content: "New request" },
      { role: "user", content: "Original user goal (still pending): New request\n[tool catalog result]\n{}" },
    ])).toBe("New request");
  });
});
