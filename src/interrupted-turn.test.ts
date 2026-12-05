import { describe, expect, it } from "vitest";
import { interruptedReply, sanitize } from "./chat-history";
import { buildWire } from "./context";

describe("cancelled turn history", () => {
  const partialCases: Array<{ partial: string; name: string }> = [
    "",
    "Partial response",
    "<<happy>>",
  ].map((partial) => ({ partial, name: JSON.stringify(partial) }));
  it.each(partialCases)(
    "preserves the cancelled boundary for $name",
    ({ partial }) => {
      const history = sanitize([
        { role: "user", text: "Old request" },
        interruptedReply(partial),
        { role: "user", text: "New request" },
      ]);
      const wire = buildWire(history);
      if (partial && partial !== "<<happy>>") {
        expect(wire.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "user",
        ]);
        expect(wire[0]).toMatchObject({ historyContext: true });
        expect(wire[0].content).toContain("Old request");
        expect(wire[1].content).toBe(partial);
        expect(wire[2].content).toBe("New request");
      } else {
        expect(wire[0]).toMatchObject({ historyContext: true });
        expect(wire[0].content).toContain("Old request");
        expect(wire[1]).toEqual({ role: "user", content: "New request" });
      }
      expect(JSON.stringify(wire)).not.toContain("Response interrupted");
    },
  );

  it("preserves legacy transcripts", () => {
    const history = [
      { role: "user", text: "Hi" },
      { role: "assistant", text: "Hello" },
    ];
    expect(sanitize(history)).toEqual(history);
  });
});
